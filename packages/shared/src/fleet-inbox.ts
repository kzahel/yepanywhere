import type { InboxItem } from "./inbox.js";

export type FleetHostStatus =
  | "connected"
  | "connecting"
  | "reconnecting"
  | "offline"
  | "unsupported"
  | "auth-required";

export interface FleetHostWebTarget {
  relayUsername?: string;
  relayUrl?: string;
  directUrl?: string;
}

export interface FleetHostSummary {
  serverId: string;
  local: boolean;
  icon?: string;
  label?: string;
  hostname?: string;
  os?: string;
  architecture?: string;
  status: FleetHostStatus;
  lastSyncedAt?: string;
  lastError?: string;
  stale?: boolean;
  webTarget?: FleetHostWebTarget;
  health?: {
    load1?: number;
    nproc?: number;
    memAvailGiB?: number;
    activeSessions: number;
  };
}

export interface FleetInboxItem extends InboxItem {
  serverId: string;
  stale?: boolean;
  createdBy?: {
    serverId: string;
    sessionId: string;
    trust: "local-authenticated" | "peer-attested";
  };
}

export interface FleetInboxResponse {
  revision: number;
  observedAt: string;
  hosts: FleetHostSummary[];
  needsAttention: FleetInboxItem[];
  active: FleetInboxItem[];
  recentActivity: FleetInboxItem[];
  unread8h: FleetInboxItem[];
  unread24h: FleetInboxItem[];
  /** Both maps use `${serverId}:${sessionId}`, including for local sessions. */
  parents?: Record<string, FleetInboxItem>;
  hiddenChildCounts?: Record<string, number>;
}

export type FleetInboxEvent =
  | { type: "fleet-snapshot"; snapshot: FleetInboxResponse }
  | { type: "fleet-updated"; revision: number }
  | { type: "fleet-host-status"; revision: number; host: FleetHostSummary };
