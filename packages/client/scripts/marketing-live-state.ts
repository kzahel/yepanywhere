/**
 * Fictional live state for the marketing screenshots that one disposable
 * server cannot produce alone: paired servers, a boss's roster and a
 * connected Agent Auth Router. Every payload has the server's own response
 * type, so a contract change fails the typecheck instead of a capture.
 *
 * As in marketing-fixtures.ts, hosts, accounts and titles are invented.
 */
import type {
  AgentAuthRouterOverview,
  AgentAuthRouterRecoveryList,
  FleetHostSummary,
  FleetInboxItem,
  FleetInboxResponse,
  InboxItem,
  ProjectBossMember,
  ProjectBossRoster,
  UrlProjectId,
} from "@yep-anywhere/shared";
import type {
  AgentAuthRouterDashboardLive,
  AgentAuthRouterDashboardSnapshot,
} from "@yep-anywhere/shared/agent-auth-router";
import {
  ANTIGRAVITY_MODEL,
  BOSS_WORKERS,
  CLAUDE_MODEL,
  CODEX_MODEL,
  SESSIONS,
} from "./marketing-fixtures";

type SessionKey = keyof typeof SESSIONS;

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// ---------------------------------------------------------------------------
// Project boss
// ---------------------------------------------------------------------------

/** The supervisor session's roster, as `GET /api/project-bosses` reports it. */
export function bossRoster(
  projectId: (key: SessionKey) => UrlProjectId,
  now: number,
): ProjectBossRoster {
  const bossProject = projectId("supervisor");
  return {
    enabled: true,
    bosses: [
      {
        projectId: bossProject,
        sessionId: SESSIONS.supervisor.id,
        title: SESSIONS.supervisor.title,
      },
    ],
    members: BOSS_WORKERS.map(
      (key): ProjectBossMember => ({
        projectId: bossProject,
        sessionProjectId: projectId(key),
        sessionId: SESSIONS[key].id,
        title: SESSIONS[key].title,
      }),
    ),
    asOf: now,
  };
}

// ---------------------------------------------------------------------------
// Fleet Inbox
// ---------------------------------------------------------------------------

const LAPTOP = "0b6f2f8e-5d0c-4a57-9f35-1c2d3e4f5a01";
const BUILD_BOX = "1c7a3b9f-6e1d-4b68-8a46-2d3e4f5a6b02";
const CLOUD_DEV = "2d8b4ca0-7f2e-4c79-9b57-3e4f5a6b7c03";

type Tier =
  | "needsAttention"
  | "active"
  | "recentActivity"
  | "unread8h"
  | "unread24h";
const TIERS: readonly Tier[] = [
  "needsAttention",
  "active",
  "recentActivity",
  "unread8h",
  "unread24h",
];

function fleetHosts(now: number): FleetHostSummary[] {
  const host = (
    serverId: string,
    icon: string,
    label: string,
    os: string,
    load1: number,
    nproc: number,
    activeSessions: number,
  ): FleetHostSummary => ({
    serverId,
    local: serverId === LAPTOP,
    icon,
    label,
    hostname: label,
    os,
    status: "connected",
    lastSyncedAt: new Date(now).toISOString(),
    webTarget: { directUrl: `https://${label}.example.com` },
    health: { load1, nproc, activeSessions },
  });
  return [
    host(LAPTOP, "💻", "macbook-pro", "darwin", 2.4, 12, 6),
    host(BUILD_BOX, "🗄️", "build-box", "linux", 7.8, 32, 4),
    host(CLOUD_DEV, "☁️", "cloud-dev", "linux", 1.6, 8, 2),
  ];
}

/** Sessions on the paired servers, by tier. */
function peerRows(now: number): Partial<Record<Tier, FleetInboxItem[]>> {
  let serial = 0;
  const row = (
    serverId: string,
    projectName: string,
    sessionTitle: string,
    provider: "claude" | "codex" | "antigravity",
    ageMinutes: number,
    extra: Partial<FleetInboxItem> = {},
  ): FleetInboxItem => ({
    serverId,
    sessionId: `6f000000-0000-4000-8000-${String(++serial).padStart(12, "0")}`,
    projectId: `fleet-${projectName}`,
    projectName,
    sessionTitle,
    updatedAt: new Date(now - ageMinutes * MINUTE).toISOString(),
    modelConfig: {
      provider,
      model: {
        claude: CLAUDE_MODEL,
        codex: CODEX_MODEL,
        antigravity: ANTIGRAVITY_MODEL,
      }[provider],
    },
    ...extra,
  });
  const running = { activity: "in-turn" } as const;
  const supervisor = row(
    BUILD_BOX,
    "acme-api",
    "Roll out passkey sign-in",
    "antigravity",
    0.4,
    { ...running, labels: ["supervisor"] },
  );
  const launched = {
    createdBy: {
      serverId: supervisor.serverId,
      sessionId: supervisor.sessionId,
      trust: "peer-attested",
    },
  } as const;
  return {
    needsAttention: [
      row(
        CLOUD_DEV,
        "webapp",
        "Build the passkey settings screen",
        "codex",
        1.1,
        {
          ...launched,
          activity: "waiting-input",
          pendingInputType: "tool-approval",
          pendingRequestId: "fleet-approval-1",
          labels: ["implementor"],
        },
      ),
    ],
    active: [
      supervisor,
      row(
        BUILD_BOX,
        "acme-api",
        "Add WebAuthn registration endpoints",
        "claude",
        1.2,
        { ...running, ...launched, labels: ["implementor"] },
      ),
      row(
        BUILD_BOX,
        "design-tokens",
        "Publish the dark theme token set",
        "claude",
        5,
        running,
      ),
    ],
    recentActivity: [
      row(CLOUD_DEV, "acme-api", "Review the WebAuthn endpoints", "codex", 4, {
        ...launched,
        hasUnread: true,
        labels: ["reviewer"],
      }),
      row(CLOUD_DEV, "webapp", "Cut the dashboard bundle size", "codex", 16, {
        hasUnread: true,
      }),
    ],
  };
}

/** The hub's aggregate: this server's own Inbox rows and its peers'. */
export function fleetSnapshot(
  local: Partial<Record<Tier, InboxItem[]>>,
  now: number,
): FleetInboxResponse {
  const workers = new Set<string>(BOSS_WORKERS.map((key) => SESSIONS[key].id));
  const peers = peerRows(now);
  const tier = (name: Tier): FleetInboxItem[] =>
    [
      ...(local[name] ?? []).map(
        (item): FleetInboxItem => ({
          ...item,
          serverId: LAPTOP,
          ...(workers.has(item.sessionId)
            ? {
                createdBy: {
                  serverId: LAPTOP,
                  sessionId: SESSIONS.supervisor.id,
                  trust: "local-authenticated",
                },
              }
            : {}),
        }),
      ),
      ...(peers[name] ?? []),
    ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return {
    revision: 1,
    observedAt: new Date(now).toISOString(),
    hosts: fleetHosts(now),
    ...(Object.fromEntries(TIERS.map((name) => [name, tier(name)])) as Record<
      Tier,
      FleetInboxItem[]
    >),
  };
}

// ---------------------------------------------------------------------------
// Agent Auth Router
// ---------------------------------------------------------------------------

export const ROUTER_ID = "conn-team";

type Account = AgentAuthRouterOverview["accounts"][number];

function routerOverview(now: number): AgentAuthRouterOverview {
  const at = (offset: number) => new Date(now + offset).toISOString();
  const account = (
    id: string,
    provider: Account["provider"],
    windows: [bucket: string, minutes: number, used: number, reset: number][],
  ): Account => ({
    id,
    // One person signs in to several providers with the same address.
    displayName: `${id.split(".")[0]}@example.com`,
    provider,
    enabled: true,
    renewal: "manual",
    freshness: "fresh",
    models: [],
    catalogAt: at(-MINUTE),
    attemptedAt: at(-8 * SECOND),
    error: null,
    quota: { observedAt: at(-12 * SECOND), source: "inference" },
    windows: windows.map(([bucket, windowMinutes, usedPercent, reset]) => ({
      bucket,
      windowMinutes,
      usedPercent,
      remainingPercent: 100 - usedPercent,
      resetsAt: at(reset),
      scope: "all",
    })),
  });
  const pool = (id: string, provider: Account["provider"], ids: string[]) => ({
    id: `pool-${id}`,
    name: id,
    provider,
    accountIds: ids,
    policy: "weekly-pace" as const,
    revision: 1,
    bindings: ids.map((accountId) => ({ accountId, count: 1 })),
  });
  return {
    canManagePools: false,
    supportedPolicies: [
      "manual",
      "round-robin",
      "most-remaining",
      "weekly-pace",
    ],
    observedAt: at(-5 * SECOND),
    quotaFreshSeconds: 120,
    pools: [
      pool("claude-team", "claude", ["alex.claude", "team.claude"]),
      pool("codex-team", "codex", ["alex.codex", "team.codex"]),
      pool("antigravity", "antigravity", ["alex.antigravity"]),
    ],
    accounts: [
      account("alex.claude", "claude", [
        ["five_hour", 300, 38, 2.6 * HOUR],
        ["seven_day", 10_080, 46, 3.5 * DAY],
      ]),
      account("team.claude", "claude", [
        ["five_hour", 300, 12, 4.1 * HOUR],
        ["seven_day", 10_080, 71, 1.8 * DAY],
      ]),
      account("alex.codex", "codex", [
        ["codex:primary", 10_080, 54, 2.9 * DAY],
      ]),
      account("team.codex", "codex", [
        ["codex:primary", 10_080, 23, 5.2 * DAY],
      ]),
      account("alex.antigravity", "antigravity", [
        ["gemini-5h", 300, 27, 3.2 * HOUR],
        ["gemini-weekly", 10_080, 34, 4.4 * DAY],
      ]),
    ],
  };
}

export function routerConnections(now: number): AgentAuthRouterRecoveryList {
  return {
    defaultRouterId: ROUTER_ID,
    defaultPairingName: "Yep Anywhere on macbook-pro",
    routers: [
      {
        id: ROUTER_ID,
        routerId: "router-team",
        label: "router.example.com",
        host: "router.example.com",
        connectionKind: "hosted",
        isDefault: true,
        state: "connected",
        reachable: true,
        checkedAt: new Date(now - 5 * SECOND).toISOString(),
        pendingCancellations: 0,
        accounts: routerOverview(now).accounts.map(
          ({ id, displayName, provider, enabled, renewal }) => ({
            id,
            displayName,
            provider,
            enabled,
            renewal,
          }),
        ),
      },
    ],
  };
}

export function routerDashboard(now: number): AgentAuthRouterDashboardSnapshot {
  type Scope = AgentAuthRouterDashboardLive["scopes"][string];
  const scope = (active: number, input: number, output: number): Scope => {
    const rate = {
      input: input * 0.08,
      cacheRead: input * 0.9,
      cacheWrite: input * 0.02,
      output,
      reasoning: output * 0.2,
      requests: active * 0.15,
      errors: 0,
      bytesUp: input * 5,
      bytesDown: output * 12,
      unreported: 0,
    };
    const minute = Object.fromEntries(
      Object.entries(rate).map(([key, value]) => [key, Math.round(value * 60)]),
    ) as typeof rate;
    return { active, sessions: active, rate, minute };
  };
  const accounts: [string, number, number, number, number[]][] = [
    ["alex.claude", 2, 9_400, 118, [12, 48, 30, 62, 38, 95, 70, 84, 88, 60]],
    ["team.claude", 1, 4_100, 52, [0, 5, 22, 18, 40, 28, 32, 45, 38, 41]],
    ["alex.codex", 1, 3_600, 44, [8, 14, 20, 28, 12, 18, 32, 24, 30, 26]],
    ["team.codex", 1, 2_900, 37, [0, 0, 14, 20, 8, 0, 16, 32, 24, 19]],
    [
      "alex.antigravity",
      1,
      6_200,
      86,
      [20, 34, 55, 42, 78, 66, 90, 82, 74, 88],
    ],
  ];
  const total = (index: 1 | 2 | 3) =>
    accounts.reduce((sum, row) => sum + row[index], 0);
  const requests: [string, string, string, number, number][] = [
    ["alex.claude", "claude-team", CLAUDE_MODEL, 6, 0.42],
    ["alex.antigravity", "antigravity", ANTIGRAVITY_MODEL, 14, 0.09],
    ["alex.codex", "codex-team", CODEX_MODEL, 31, 0.27],
    ["team.claude", "claude-team", CLAUDE_MODEL, 48, 0.36],
    ["team.codex", "codex-team", CODEX_MODEL, 75, 0.18],
  ];
  const sessions: [string, string, string, number, number, number][] = [
    [SESSIONS.exportApi.id, "alex.claude", CLAUDE_MODEL, 6, 28, 11.76],
    [
      SESSIONS.supervisor.id,
      "alex.antigravity",
      ANTIGRAVITY_MODEL,
      14,
      19,
      1.71,
    ],
    [SESSIONS.exportDialog.id, "alex.codex", CODEX_MODEL, 31, 24, 6.48],
    [SESSIONS.webhookFlake.id, "team.claude", CLAUDE_MODEL, 48, 22, 7.92],
    [SESSIONS.dashboardPerf.id, "team.codex", CODEX_MODEL, 75, 20, 3.55],
  ];
  return {
    integrationId: "macbook-pro",
    integrationName: "Yep Anywhere on macbook-pro",
    grantAll: true,
    showFableQuota: true,
    limitResetsEnabled: true,
    range: "1h",
    overview: routerOverview(now),
    live: {
      at: now,
      scopes: {
        all: scope(total(1), total(2), total(3)),
        ...Object.fromEntries(
          accounts.map(([id, active, input, output]) => [
            `account:${id}`,
            scope(active, input, output),
          ]),
        ),
      },
      quota: {},
      quotaAt: {},
      quotaChecking: [],
    },
    requests: requests.map(([accountId, poolId, model, age, cost], index) => ({
      id: 100 - index,
      startedAt: now - age * SECOND,
      endedAt: now - (age - 5) * SECOND,
      client: "Yep Anywhere (macbook-pro)",
      accountId,
      poolId: `pool-${poolId}`,
      sessionId: `s-${100 - index}`,
      route: "/v1/messages",
      model,
      status: 200,
      outcome: "ok",
      usage: {
        input: 5_200,
        cacheRead: 164_000,
        cacheWrite: 3_100,
        output: 1_900,
      },
      estimated: false,
      cost,
      costFlags: 0,
      isSelf: true,
    })),
    sessions: sessions.map(([id, account, model, age, count, cost]) => ({
      sessionId: id,
      client: "Yep Anywhere (macbook-pro)",
      accountIds: [account],
      model,
      firstAt: now - 40 * MINUTE,
      lastAt: now - age * SECOND,
      requests: count,
      errors: 0,
      usage: {
        input: count * 5_200,
        cacheRead: count * 164_000,
        cacheWrite: count * 3_100,
        output: count * 1_900,
      },
      estimated: false,
      cost: { cost, low: cost, requests: count, unpriced: 0, estimated: 0 },
      isSelf: true,
    })),
    activity: {
      bucketMs: 30_000,
      accounts: Object.fromEntries(
        accounts.map(([id, , , , activity]) => [id, activity]),
      ),
    },
    cost: { total: 31.42, estimated: false, unpriced: 0 },
  };
}
