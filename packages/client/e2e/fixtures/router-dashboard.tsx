import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import type {
  AgentAuthRouterOverview,
  AgentAuthRouterRecoveryList,
} from "@yep-anywhere/shared";
import type { AgentAuthRouterDashboardSnapshot } from "@yep-anywhere/shared/agent-auth-router";
import { RouterDashboardPage } from "../../src/pages/RouterDashboardPage";
import { I18nProvider } from "../../src/i18n";
import "../../src/styles/purposeGlobals";

const now = Date.now();
const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();

const hostedOverview: AgentAuthRouterOverview = {
  canManagePools: false,
  supportedPolicies: ["manual", "round-robin", "most-remaining", "weekly-pace"],
  observedAt: iso(-5_000),
  quotaFreshSeconds: 120,
  pools: [
    {
      id: "pool-claude-work",
      name: "work-claude",
      provider: "claude",
      accountIds: ["claude-kyle-1", "claude-kyle-2"],
      policy: "weekly-pace",
      revision: 3,
      bindings: [
        { accountId: "claude-kyle-1", count: 2 },
        { accountId: "claude-kyle-2", count: 1 },
      ],
    },
    {
      id: "pool-codex-personal",
      name: "personal-codex",
      provider: "codex",
      accountIds: ["codex-kyle"],
      policy: "weekly-pace",
      revision: 2,
      bindings: [{ accountId: "codex-kyle", count: 1 }],
    },
    {
      id: "pool-agy-personal",
      name: "personal-antigravity",
      provider: "antigravity",
      accountIds: ["agy-kyle-1", "agy-kyle-2"],
      policy: "weekly-pace",
      revision: 4,
      bindings: [
        { accountId: "agy-kyle-1", count: 2 },
        { accountId: "agy-kyle-2", count: 1 },
      ],
    },
  ],
  accounts: [
    {
      id: "claude-kyle-1",
      displayName: "kyle@tom.fit",
      provider: "claude",
      enabled: true,
      renewal: "manual",
      freshness: "fresh",
      models: [],
      catalogAt: iso(-60_000),
      attemptedAt: iso(-5_000),
      error: null,
      loginExpiresAt: iso(10 * 86_400_000),
      quota: {
        observedAt: iso(-12_000),
        source: "inference",
        planType: "max_20x",
        limitResets: {
          observedAt: iso(-12_000),
          available: 2,
          resets: [
            {
              label: "Weekly reset",
              available: 1,
              total: 2,
              expiresAt: iso(18 * 3_600_000),
              usableNow: true,
            },
            {
              label: "Bonus reset",
              available: 1,
              total: 1,
              expiresAt: iso(5 * 86_400_000),
              usableNow: true,
            },
          ],
        },
      },
      windows: [
        {
          bucket: "five_hour",
          windowMinutes: 300,
          usedPercent: 22,
          remainingPercent: 78,
          resetsAt: iso(180 * 60_000),
          scope: "all",
        },
        {
          bucket: "seven_day",
          windowMinutes: 10080,
          usedPercent: 48,
          remainingPercent: 52,
          resetsAt: iso(4 * 86_400_000),
          scope: "all",
        },
        {
          bucket: "seven_day_fable",
          windowMinutes: 10080,
          usedPercent: 67,
          remainingPercent: 33,
          resetsAt: iso(4 * 86_400_000),
          scope: "opus",
        },
      ],
    },
    {
      id: "claude-kyle-2",
      displayName: "kyle.claude@tom.fit",
      provider: "claude",
      enabled: true,
      renewal: "manual",
      freshness: "fresh",
      models: [],
      catalogAt: iso(-60_000),
      attemptedAt: iso(-10_000),
      error: null,
      loginExpiresAt: iso(30 * 3_600_000),
      quota: {
        observedAt: iso(-45_000),
        source: "probe",
        planType: "max_20x",
      },
      windows: [
        {
          bucket: "five_hour",
          windowMinutes: 300,
          usedPercent: 59,
          remainingPercent: 41,
          resetsAt: iso(110 * 60_000),
          scope: "all",
        },
        {
          bucket: "seven_day",
          windowMinutes: 10080,
          usedPercent: 95,
          remainingPercent: 5,
          resetsAt: iso(2 * 86_400_000),
          scope: "all",
        },
      ],
    },
    {
      id: "codex-kyle",
      displayName: "kgraehl@gmail.com",
      provider: "codex",
      enabled: true,
      renewal: "manual",
      freshness: "fresh",
      models: [],
      catalogAt: iso(-120_000),
      attemptedAt: iso(-30_000),
      error: null,
      creditUse: "on-request",
      quota: {
        observedAt: iso(-90_000),
        source: "probe",
        planType: "pro",
        credits: {
          hasCredits: true,
          unlimited: false,
          balance: "42.50",
          spendControlReached: false,
        },
      },
      windows: [
        {
          bucket: "codex:primary",
          windowMinutes: 10080,
          usedPercent: 65,
          remainingPercent: 35,
          resetsAt: iso(3 * 86_400_000),
          scope: "all",
        },
      ],
    },
    {
      id: "agy-kyle-1",
      displayName: "kylejosephgraehl@gmail.com",
      provider: "antigravity",
      enabled: true,
      renewal: "manual",
      freshness: "fresh",
      models: [],
      catalogAt: iso(-60_000),
      attemptedAt: iso(-5_000),
      error: null,
      quota: {
        observedAt: iso(-20_000),
        source: "inference",
      },
      windows: [
        {
          bucket: "gemini-5h",
          windowMinutes: 300,
          usedPercent: 12,
          remainingPercent: 88,
          resetsAt: iso(220 * 60_000),
          scope: "gemini",
        },
        {
          bucket: "gemini-weekly",
          windowMinutes: 10080,
          usedPercent: 16,
          remainingPercent: 84,
          resetsAt: iso(5.5 * 86_400_000),
          scope: "gemini",
        },
        {
          bucket: "3p-weekly",
          windowMinutes: 10080,
          usedPercent: 3,
          remainingPercent: 97,
          resetsAt: iso(5 * 86_400_000),
          scope: "3p",
        },
      ],
    },
    {
      id: "agy-kyle-2",
      displayName: "kylegraehl@gmail.com",
      provider: "antigravity",
      enabled: true,
      renewal: "manual",
      freshness: "stale",
      models: [],
      catalogAt: iso(-180_000),
      attemptedAt: iso(-1_200_000),
      error: null,
      quota: {
        observedAt: iso(-1_200_000),
        source: "probe",
      },
      windows: [
        {
          bucket: "gemini-5h",
          windowMinutes: 300,
          usedPercent: 14,
          remainingPercent: 86,
          resetsAt: iso(190 * 60_000),
          scope: "gemini",
        },
        {
          bucket: "gemini-weekly",
          windowMinutes: 10080,
          usedPercent: 82,
          remainingPercent: 18,
          resetsAt: iso(4.5 * 86_400_000),
          scope: "gemini",
        },
      ],
    },
  ],
};

const localOverview: AgentAuthRouterOverview = {
  canManagePools: false,
  supportedPolicies: ["manual", "weekly-pace"],
  observedAt: iso(-30_000),
  quotaFreshSeconds: 120,
  pools: [],
  accounts: [
    {
      id: "local-claude",
      displayName: "local-dev@example.com",
      provider: "claude",
      enabled: true,
      renewal: "manual",
      freshness: "fresh",
      models: [],
      catalogAt: iso(-60_000),
      attemptedAt: iso(-30_000),
      error: null,
      quota: { observedAt: iso(-30_000), source: "probe" },
      windows: [
        {
          bucket: "five_hour",
          windowMinutes: 300,
          usedPercent: 10,
          remainingPercent: 90,
          resetsAt: iso(240 * 60_000),
          scope: "all",
        },
      ],
    },
  ],
};

const hostedSnapshot: AgentAuthRouterDashboardSnapshot = {
  integrationId: "ya-work-desktop",
  integrationName: "Yep Anywhere on work-desktop",
  grantAll: true,
  showFableQuota: true,
  limitResetsEnabled: true,
  range: "1h",
  overview: hostedOverview,
  live: {
    at: now,
    scopes: {
      all: {
        active: 3,
        sessions: 3,
        rate: {
          input: 1200,
          cacheRead: 13800,
          cacheWrite: 420,
          output: 129,
          reasoning: 24,
          requests: 0.45,
          errors: 0,
          bytesUp: 84000,
          bytesDown: 2200,
          unreported: 0,
        },
        minute: {
          input: 72000,
          cacheRead: 828000,
          cacheWrite: 25200,
          output: 7740,
          reasoning: 1440,
          requests: 28,
          errors: 0,
          bytesUp: 5040000,
          bytesDown: 132000,
          unreported: 0,
        },
      },
      "account:agy-kyle-1": {
        active: 2,
        sessions: 2,
        rate: {
          input: 640,
          cacheRead: 9800,
          cacheWrite: 210,
          output: 86,
          reasoning: 12,
          requests: 0.3,
          errors: 0,
          bytesUp: 42000,
          bytesDown: 1400,
          unreported: 0,
        },
        minute: {
          input: 38400,
          cacheRead: 588000,
          cacheWrite: 12600,
          output: 5160,
          reasoning: 720,
          requests: 18,
          errors: 0,
          bytesUp: 2520000,
          bytesDown: 84000,
          unreported: 0,
        },
      },
      "account:claude-kyle-1": {
        active: 1,
        sessions: 1,
        rate: {
          input: 560,
          cacheRead: 4000,
          cacheWrite: 210,
          output: 43,
          reasoning: 12,
          requests: 0.15,
          errors: 0,
          bytesUp: 42000,
          bytesDown: 800,
          unreported: 0,
        },
        minute: {
          input: 33600,
          cacheRead: 240000,
          cacheWrite: 12600,
          output: 2580,
          reasoning: 720,
          requests: 10,
          errors: 0,
          bytesUp: 2520000,
          bytesDown: 48000,
          unreported: 0,
        },
      },
    },
    quota: {},
    quotaAt: {},
    quotaChecking: [],
  },
  requests: [
    {
      id: 101,
      startedAt: now - 12_000,
      endedAt: null,
      client: "Yep Anywhere (work-desktop)",
      accountId: "agy-kyle-1",
      poolId: "pool-agy-personal",
      sessionId: "agy:6922",
      route: "/v1internal:streamGenerateContent",
      model: "gemini-4-neon",
      status: 200,
      outcome: "active",
      usage: { input: 24000, cacheRead: 480000, cacheWrite: 0, output: 1800 },
      estimated: true,
      cost: 0.39,
      costFlags: 0,
      isSelf: true,
    },
    {
      id: 100,
      startedAt: now - 95_000,
      endedAt: now - 81_000,
      client: "Yep Anywhere (mac-studio)",
      accountId: "claude-kyle-1",
      poolId: "pool-claude-work",
      sessionId: "cld:8f8d",
      route: "/v1/messages",
      model: "claude-opus-5-5",
      status: 200,
      outcome: "ok",
      usage: {
        input: 45000,
        cacheRead: 1120000,
        cacheWrite: 12000,
        output: 6200,
      },
      estimated: false,
      cost: 1.69,
      costFlags: 0,
      isSelf: false,
    },
  ],
  sessions: [
    {
      sessionId: "agy:6922",
      client: "Yep Anywhere (work-desktop)",
      accountIds: ["agy-kyle-1"],
      model: "gemini-4-neon",
      firstAt: now - 1_800_000,
      lastAt: now - 12_000,
      requests: 42,
      errors: 0,
      usage: {
        input: 160000,
        cacheRead: 4140000,
        cacheWrite: 0,
        output: 33000,
      },
      estimated: false,
      cost: { cost: 1.69, low: 1.69, requests: 42, unpriced: 0, estimated: 0 },
      isSelf: true,
    },
    {
      sessionId: "cld:8f8d",
      client: "Yep Anywhere (mac-studio)",
      accountIds: ["claude-kyle-1"],
      model: "claude-opus-5-5",
      firstAt: now - 900_000,
      lastAt: now - 81_000,
      requests: 17,
      errors: 0,
      usage: {
        input: 120000,
        cacheRead: 1080000,
        cacheWrite: 45000,
        output: 18000,
      },
      estimated: false,
      cost: { cost: 2.15, low: 2.15, requests: 17, unpriced: 0, estimated: 0 },
      isSelf: false,
    },
  ],
  activity: {
    bucketMs: 30_000,
    accounts: {
      "claude-kyle-1": [12, 48, 30, 62, 18, 95, 70, 44, 88, 60, 35, 52],
      "claude-kyle-2": [0, 5, 22, 18, 40, 28, 12, 0, 0, 15, 10, 4],
      "codex-kyle": [0, 0, 14, 20, 8, 0, 0, 32, 24, 10, 0, 0],
      "agy-kyle-1": [20, 34, 55, 42, 78, 66, 90, 110, 82, 95, 74, 88],
      "agy-kyle-2": [5, 0, 0, 12, 8, 0, 0, 0, 6, 4, 0, 0],
    },
  },
  cost: { total: 48.2, estimated: false, unpriced: 0 },
};

const recoveryList: AgentAuthRouterRecoveryList = {
  defaultRouterId: "conn-hosted",
  defaultPairingName: "Yep Anywhere on work-desktop",
  routers: [
    {
      id: "conn-hosted",
      routerId: "router-hosted-1",
      label: "aar.graehlarts.com",
      host: "aar.graehlarts.com",
      connectionKind: "hosted",
      isDefault: true,
      state: "connected",
      reachable: true,
      checkedAt: iso(-5_000),
      pendingCancellations: 0,
      accounts: hostedOverview.accounts.map((a) => ({
        id: a.id,
        displayName: a.displayName,
        provider: a.provider,
        enabled: a.enabled,
        renewal: a.renewal,
      })),
    },
    {
      id: "conn-local",
      routerId: "router-local-1",
      label: "Local AAR",
      isDefault: false,
      state: "connected",
      reachable: true,
      checkedAt: iso(-30_000),
      pendingCancellations: 0,
      accounts: localOverview.accounts.map((a) => ({
        id: a.id,
        displayName: a.displayName,
        provider: a.provider,
        enabled: a.enabled,
        renewal: a.renewal,
      })),
    },
  ],
};

const originalFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;

  if (url.endsWith("/api/version") || url.includes("/api/version?")) {
    return new Response(
      JSON.stringify({
        current: "0.15.2",
        capabilities: [
          "agent-auth-router",
          "agent-auth-router-recovery",
          "agent-auth-router-pools",
          "agent-auth-router-multi",
          "agent-auth-router-hosted",
          "agent-auth-router-antigravity",
          "agent-auth-router-dashboard",
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }
  if (url.includes("/api/auth/status")) {
    return new Response(
      JSON.stringify({ authenticated: true, authEnabled: false }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }
  if (url.endsWith("/api/settings") || url.includes("/api/settings?")) {
    return new Response(
      JSON.stringify({ settings: { limitedUsersEnabled: false } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }
  if (url.includes("/api/agent-auth-router/connections/recovery")) {
    return new Response(JSON.stringify(recoveryList), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.includes("/connections/conn-hosted/dashboard/stream")) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `event: snapshot\ndata: ${JSON.stringify(hostedSnapshot)}\n\n`,
          ),
        );
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  }
  if (url.includes("/connections/conn-local/dashboard/stream")) {
    return new Response(JSON.stringify({ error: "not supported" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.includes("/connections/conn-local/dashboard")) {
    return new Response(
      JSON.stringify({
        telemetrySupported: false,
        range: "1h",
        overview: localOverview,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }
  if (url.includes("/connections/conn-local/overview")) {
    return new Response(JSON.stringify(localOverview), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.includes("/overview/refresh")) {
    return new Response(JSON.stringify(hostedOverview), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return originalFetch(input, init);
};

function FixtureShell() {
  const [isWideScreen, setIsWideScreen] = useState(
    () => window.innerWidth >= 768,
  );
  useEffect(() => {
    const onResize = () => setIsWideScreen(window.innerWidth >= 768);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return (
    <Outlet
      context={{
        openSidebar: () => {},
        isWideScreen,
        isSidebarCollapsed: false,
        toggleSidebar: () => {},
      }}
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <I18nProvider>
    <MemoryRouter initialEntries={["/routers"]}>
      <Routes>
        <Route element={<FixtureShell />}>
          <Route path="/routers" element={<RouterDashboardPage />} />
          <Route
            path="/settings/providers"
            element={<div>Providers Settings</div>}
          />
        </Route>
      </Routes>
    </MemoryRouter>
  </I18nProvider>,
);
