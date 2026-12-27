/*
 * Reference scene: the Fleet Inbox and the launcher provenance that every
 * server shows, drawn by the shipped components from fixture snapshots.
 * Nothing here reads a server.
 */
import type {
  FleetHostSummary,
  FleetInboxItem,
  FleetInboxResponse,
} from "@yep-anywhere/shared";
import { MemoryRouter } from "react-router-dom";
import type { FleetRowContext } from "../../src/components/FleetInboxRow";
import { FleetInboxView } from "../../src/components/FleetInboxView";
import { FleetTreeCard } from "../../src/components/FleetTreeCard";
import { InboxSessionMetadata } from "../../src/components/InboxSessionMetadata";
import { SessionParentBar } from "../../src/components/SessionParentBar";
import { Badge } from "../../src/components/ui/Badge";
import {
  buildFleetSections,
  indexFleetInbox,
} from "../../src/lib/fleetInboxHierarchy";
import type { SpecimenMeta } from "../specimen";

export default {
  title: "Scenes/Fleet inbox",
  component: FleetInboxView,
  parameters: {
    layer: "scene",
    width: "fill",
    description:
      "One hub's view of five paired servers: host chips, cross-server creation trees, cached rows of a server that is not answering, and inline approvals. Fixture snapshots only.",
  },
} satisfies SpecimenMeta;

const HUB = "hub";
const MAC = "mac";
const GYM = "gym";
const VM = "vm";
const DECK = "deck";

const hosts: FleetHostSummary[] = [
  {
    serverId: HUB,
    local: true,
    icon: "☁️",
    label: "work-desktop",
    status: "connected",
    health: { load1: 3.4, nproc: 24, activeSessions: 3 },
  },
  {
    serverId: MAC,
    local: false,
    icon: "🍏",
    label: "mac-mini",
    status: "connected",
    health: { load1: 0.8, nproc: 8, activeSessions: 1 },
    webTarget: { relayUsername: "mac-mini" },
  },
  {
    serverId: GYM,
    local: false,
    icon: "🏋️",
    label: "gym",
    status: "connected",
    health: { load1: 11.2, nproc: 16, activeSessions: 2 },
    webTarget: { directUrl: "http://gym.example:3400" },
  },
  {
    serverId: VM,
    local: false,
    icon: "🐧",
    label: "linuxvm",
    status: "reconnecting",
    stale: true,
    lastError: "connect timeout",
    webTarget: { directUrl: "http://linuxvm.example:3400" },
  },
  {
    serverId: DECK,
    local: false,
    icon: "🎮",
    label: "steamdeck",
    status: "offline",
    stale: true,
  },
];

const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();

const item = (
  serverId: string,
  sessionId: string,
  sessionTitle: string,
  extra: Partial<FleetInboxItem> = {},
): FleetInboxItem => ({
  serverId,
  sessionId,
  sessionTitle,
  projectId: "yepanywhere",
  projectName: "yepanywhere",
  updatedAt: minutesAgo(4),
  ...extra,
});

const from = (
  serverId: string,
  sessionId: string,
): Pick<FleetInboxItem, "createdBy"> => ({
  createdBy: { serverId, sessionId, trust: "peer-attested" },
});

const snapshot: FleetInboxResponse = {
  revision: 12,
  observedAt: minutesAgo(0),
  hosts,
  needsAttention: [
    item(GYM, "impl", "Implement fleet host strip", {
      pendingInputType: "tool-approval",
      pendingRequestId: "req-1",
      labels: ["implementor"],
      modelConfig: { provider: "codex", model: "gpt-5-codex", effort: "high" },
      ...from(HUB, "boss"),
    }),
  ],
  active: [
    item(HUB, "boss", "Supervise the fleet inbox rollout across all hosts", {
      activity: "in-turn",
      labels: ["supervisor"],
      modelConfig: { provider: "claude", model: "opus", effort: "high" },
    }),
    item(MAC, "review", "Review slice 3 client changes", {
      activity: "in-turn",
      labels: ["reviewer"],
      modelConfig: { provider: "claude", model: "sonnet" },
      ...from(HUB, "boss"),
    }),
    item(VM, "wayland", "Wayland capture smoke test", {
      activity: "in-turn",
      stale: true,
      updatedAt: minutesAgo(38),
      ...from(HUB, "boss"),
    }),
    item(HUB, "docs", "Tighten the peer access topic", {
      activity: "in-turn",
      projectId: "dotfiles",
      projectName: "dotfiles",
      modelConfig: { provider: "claude", model: "haiku" },
    }),
  ],
  recentActivity: [
    item(GYM, "bench", "Benchmark the relay throughput regression", {
      hasUnread: true,
      updatedAt: minutesAgo(12),
      modelConfig: { provider: "codex", model: "gpt-5" },
      ...from(MAC, "review"),
    }),
  ],
  unread8h: [
    item(DECK, "deck", "Steam Deck touch target audit", {
      hasUnread: true,
      stale: true,
      updatedAt: minutesAgo(190),
    }),
  ],
  unread24h: [],
  hiddenChildCounts: { "hub:boss": 2 },
};

const viewer = {
  basePath: "",
  origin: "http://work-desktop.example:3400",
  servesRelayRoutes: false,
};

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <MemoryRouter>
      <div style={{ display: "flex", flexDirection: "column" }}>{children}</div>
    </MemoryRouter>
  );
}

export function Grouped() {
  return (
    <Frame>
      <FleetInboxView
        fleet={{
          snapshot,
          orderVersion: 1,
          loading: false,
          error: null,
          unavailable: false,
          refresh: async () => {},
          refreshing: false,
        }}
      />
    </Frame>
  );
}
Grouped.storyName = "Grouped across servers";

export function FlatRows() {
  const index = indexFleetInbox(snapshot);
  const sections = buildFleetSections(index, "flat");
  const context: FleetRowContext = {
    hosts: new Map(hosts.map((host) => [host.serverId, host])),
    rows: index.rows,
    viewer,
  };
  return (
    <Frame>
      <ul
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 8,
          margin: 0,
          padding: 16,
          listStyle: "none",
        }}
      >
        {[
          ...sections.needsAttention,
          ...sections.active,
          ...sections.recentActivity,
        ].map((group) => (
          <FleetTreeCard
            key={group.root.sessionId}
            group={group}
            expanded={false}
            onToggleExpanded={() => {}}
            context={context}
          />
        ))}
      </ul>
    </Frame>
  );
}
FlatRows.storyName = "Flat rows with launch routes";

export function LauncherProvenance() {
  const peer = {
    serverId: HUB,
    sessionId: "boss",
    serverLabel: "work-desktop",
    serverIcon: "☁️",
    titleHint: "Supervise the fleet inbox rollout",
  };
  return (
    <Frame>
      <SessionParentBar
        href="http://work-desktop.example:3400/inbox"
        external
        label="Launched by"
        icon={<span aria-hidden="true">☁️</span>}
        title="work-desktop · Supervise the fleet inbox rollout"
      >
        <Badge size="small">v0 session</Badge>
      </SessionParentBar>
      <SessionParentBar
        label="Launched by"
        icon={<span aria-hidden="true">🎮</span>}
        title="steamdeck"
      >
        <Badge size="small">v0 session</Badge>
      </SessionParentBar>
      <div style={{ padding: 16 }}>
        <InboxSessionMetadata
          item={{
            sessionId: "impl",
            projectId: "yepanywhere",
            projectName: "yepanywhere",
            updatedAt: minutesAgo(4),
            labels: ["implementor"],
            createdByPeer: peer,
            modelConfig: {
              provider: "codex",
              model: "gpt-5-codex",
              effort: "high",
            },
          }}
          showProjectName
          showActivity={false}
        />
      </div>
    </Frame>
  );
}
LauncherProvenance.storyName = "Launcher provenance on a direct host";
