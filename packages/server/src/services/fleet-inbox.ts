import type {
  FleetHostStatus,
  FleetHostSummary,
  FleetInboxResponse,
} from "@yep-anywhere/shared";
import { SUPERUSER } from "../auth/principal.js";
import { CoreApiError } from "../core-api/errors.js";
import {
  inboxFollowSchema,
  inboxSchema,
  readHostInbox,
  type InboxReader,
} from "../core-api/inbox.js";
import type { ApiReadPort } from "../core-api/read-port.js";
import type { CoreApiSources } from "../core-api/sources.js";
import { runOutsideRequestContext } from "../lib/outsideRequestContext.js";
import type { OutgoingRoute, PeerAccessManager } from "../peer-api/manager.js";
import type { SessionRelationshipStore } from "../sessions/SessionRelationshipStore.js";
import { busEventChangesSessionCollection } from "../sessions/sessionCollectionGeneration.js";
import type { EventBus } from "../watcher/EventBus.js";
import {
  type HostInbox,
  localParents,
  mergeInbox,
  webTarget,
} from "./fleet-inbox-merge.js";

interface Peer {
  id: string;
  access: OutgoingRoute;
  controller: AbortController;
  status: FleetHostStatus;
  lastError?: string;
  lastSyncedAt?: string;
  inbox?: HostInbox;
  retry?: ReturnType<typeof setTimeout>;
}

interface Listener {
  changed(revision: number, hosts: FleetHostSummary[]): void;
  close(): void;
}

interface FleetDeps {
  manager: PeerAccessManager;
  api: { read: ApiReadPort };
  sources: CoreApiSources;
  inbox: InboxReader;
  bus?: EventBus;
  relationships: () => SessionRelationshipStore;
}

const WATCH_SLOTS = 24;
const delays = [2000, 4000, 8000, 15000, 30000];

function failureStatus(error: unknown, attempts: number): FleetHostStatus {
  if (error instanceof CoreApiError) {
    if (
      error.status === 401 ||
      error.status === 403 ||
      error.code === "peer_identity_mismatch"
    )
      return "auth-required";
    if (error.status === 404 || error.status === 501) return "unsupported";
  }
  return attempts >= 3 ? "offline" : "reconnecting";
}

function pause(peer: Peer, ms: number) {
  const { signal } = peer.controller;
  return new Promise<void>((resolve) => {
    function finish() {
      clearTimeout(peer.retry);
      peer.retry = undefined;
      signal.removeEventListener("abort", finish);
      resolve();
    }
    peer.retry = setTimeout(finish, ms);
    peer.retry.unref?.();
    signal.addEventListener("abort", finish, { once: true });
  });
}

export class FleetInboxService {
  // One watcher, retry handle and protected reply (<=256 KiB) per selected
  // outgoing target. PeerAccessManager admits at most 64 targets.
  private readonly peers = new Map<string, Peer>();
  // One entry per open browser stream, released on cancel or shutdown.
  private readonly listeners = new Set<Listener>();
  // Pending status changes are folded by configured host until publication.
  private readonly statuses = new Set<string>();
  private readonly unsubscribe: () => void;
  private readonly unsubscribeBus?: () => void;
  private revision = 1;
  private authority = 0;
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private publishTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private cached?: {
    snapshot: FleetInboxResponse;
    until: number;
    localRevision: number;
  };
  private reading?: Promise<{
    snapshot: FleetInboxResponse;
    authority: number;
  }>;
  private active = 0;
  // One FIFO waiter per watcher. Leave eight of the profile's 32 SRP slots
  // for interactive commands, inbound channels and authentication.
  private readonly waiting = new Set<() => void>();

  constructor(private readonly deps: FleetDeps) {
    this.unsubscribeBus = deps.bus?.subscribe((event) => {
      if (
        busEventChangesSessionCollection(event) ||
        event.type === "session-provider-phase-changed"
      )
        this.changed();
    });
    this.unsubscribe = deps.manager.observeOutgoing((id, route) => {
      if (!id) {
        this.dispose();
        return;
      }
      this.authority++;
      const old = this.peers.get(id);
      old?.controller.abort();
      this.peers.delete(id);
      this.statuses.delete(id);
      if (route) this.start(id, route);
      else if (old) this.changed();
      this.scheduleExpiry();
    });
  }

  // A sleeping target cannot tell us when a fixed credential expires.
  // One profile deadline also covers snapshot-only grants and long backoffs.
  private scheduleExpiry() {
    clearTimeout(this.expiryTimer);
    let next = Infinity;
    for (const peer of this.peers.values()) {
      if (peer.status === "auth-required" || !peer.access.expiresAt) continue;
      if (peer.access.expiresAt <= Date.now()) this.expire(peer);
      else next = Math.min(next, peer.access.expiresAt);
    }
    if (next < Infinity)
      runOutsideRequestContext(() => {
        this.expiryTimer = setTimeout(
          () => this.scheduleExpiry(),
          Math.max(1, Math.min(2_147_483_647, next - Date.now())),
        );
        this.expiryTimer.unref?.();
      });
  }

  private expire(peer: Peer) {
    peer.controller.abort();
    this.authority++;
    peer.inbox = undefined;
    peer.lastSyncedAt = undefined;
    peer.status = "auth-required";
    peer.lastError = "unauthorized";
    this.changed(peer.id);
  }

  private start(id: string, route: OutgoingRoute, previous?: Peer) {
    const granted = route.operations.includes("inbox");
    const peer: Peer = {
      id,
      access: route,
      controller: new AbortController(),
      status: granted ? "connecting" : "auth-required",
      inbox: previous?.inbox,
      lastSyncedAt: previous?.lastSyncedAt,
    };
    this.peers.set(id, peer);
    this.changed(id);
    if (
      granted &&
      route.expiresAt !== undefined &&
      route.expiresAt <= Date.now()
    )
      this.expire(peer);
    else if (granted)
      runOutsideRequestContext(() => {
        void this.watch(peer);
      });
  }

  refreshPeer(serverId?: string) {
    if (this.closed) return;
    if (
      !serverId ||
      serverId === "self" ||
      serverId === this.deps.manager.serverId
    )
      this.changed();
    for (const peer of this.peers.values()) {
      if (serverId && serverId !== peer.id) continue;
      if (
        !peer.access.operations.includes("inbox") ||
        peer.status === "connecting"
      )
        continue;
      peer.controller.abort();
      this.start(peer.id, peer.access, peer);
    }
    this.scheduleExpiry();
  }

  private async request(peer: Peer, cursor?: number) {
    const { signal } = peer.controller;
    if (this.active >= WATCH_SLOTS)
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          this.waiting.delete(resume);
          reject(signal.reason);
        };
        const resume = () => {
          signal.removeEventListener("abort", abort);
          this.waiting.delete(resume);
          this.active++;
          resolve();
        };
        this.waiting.add(resume);
        signal.addEventListener("abort", abort, { once: true });
      });
    else this.active++;
    try {
      signal.throwIfAborted();
      const result = await this.deps.api.read(
        cursor === undefined ? "inbox" : "followInbox",
        SUPERUSER,
        {
          ownerAuthenticated: true,
          serverId: peer.id,
          signal,
          query:
            cursor === undefined
              ? undefined
              : { cursor: String(cursor), waitMs: "6000" },
        },
      );
      signal.throwIfAborted();
      if (cursor === undefined) return inboxSchema.parse(result);
      const update = inboxFollowSchema.parse(result);
      if (!update.changed && update.revision === cursor) return undefined;
      if (
        !update.changed ||
        update.revision !== update.inbox.revision ||
        update.revision === cursor
      )
        throw new CoreApiError("peer_unavailable", "Invalid Inbox cursor", 503);
      return update.inbox;
    } finally {
      this.active--;
      this.waiting.values().next().value?.();
    }
  }

  private async watch(peer: Peer) {
    const { signal } = peer.controller;
    let attempts = 0;
    let cursor: number | undefined;
    while (!signal.aborted) {
      try {
        const started = performance.now();
        const inbox = await this.request(peer, cursor);
        if (signal.aborted) return;
        if (!inbox) {
          // Protect against peers that acknowledge a long poll immediately.
          if (performance.now() - started < 1000) await pause(peer, 1000);
          continue;
        }
        if (inbox.host.id !== peer.id)
          throw new CoreApiError(
            "peer_identity_mismatch",
            "Unexpected Inbox host",
            502,
          );
        const connected = peer.status === "connected";
        peer.inbox = inbox;
        peer.status = "connected";
        peer.lastError = undefined;
        peer.lastSyncedAt = new Date().toISOString();
        cursor = inbox.revision;
        attempts = 0;
        this.changed(connected ? undefined : peer.id);
        if (!peer.access.operations.includes("followInbox")) {
          peer.status = "unsupported";
          peer.lastError = "follow_not_granted";
          this.changed(peer.id);
          return;
        }
        if (connected && performance.now() - started < 40)
          await pause(peer, 40);
      } catch (error) {
        if (signal.aborted) return;
        cursor = undefined;
        const status = failureStatus(error, ++attempts);
        const lastError =
          error instanceof CoreApiError ? error.code : "peer_unavailable";
        if (peer.status !== status || peer.lastError !== lastError) {
          peer.status = status;
          peer.lastError = lastError;
          if (status === "auth-required" || status === "unsupported") {
            this.authority++;
            peer.inbox = undefined;
            peer.lastSyncedAt = undefined;
          }
          this.changed(peer.id);
        }
        if (status === "auth-required" || status === "unsupported") return;
        await pause(peer, delays[Math.min(attempts, delays.length) - 1]!);
      }
    }
  }

  private host(peer: Peer): FleetHostSummary {
    const saved = this.deps.manager.store
      .read()
      .connections?.find((p) => p.serverId === peer.id);
    const host = peer.inbox?.host;
    return {
      serverId: peer.id,
      local: false,
      status: peer.status,
      label: saved?.label ?? host?.label,
      hostname: host?.hostname ?? saved?.identity?.hostname,
      os: host?.os ?? saved?.identity?.os,
      architecture: host?.architecture ?? saved?.identity?.architecture,
      icon: host?.icon ?? saved?.identity?.icon,
      health: host?.health,
      lastSyncedAt: peer.lastSyncedAt,
      lastError: peer.lastError,
      stale: peer.inbox && peer.status !== "connected" ? true : undefined,
      webTarget: webTarget(peer.access.route, host?.relayUsername),
    };
  }

  private changed(id?: string) {
    this.revision++;
    this.cached = undefined;
    if (!this.listeners.size && !this.peers.size) {
      clearTimeout(this.publishTimer);
      this.publishTimer = undefined;
      return;
    }
    if (id && this.listeners.size) this.statuses.add(id);
    if (this.publishTimer) return;
    runOutsideRequestContext(() => {
      this.publishTimer = setTimeout(
        () => {
          this.publishTimer = undefined;
          // Keep the local projection warm between browser connections, without
          // polling the catalog. A failed warm-up can be retried by the next GET.
          if (this.peers.size && !this.cached && !this.reading)
            void this.snapshot().catch(() => {});
          const hosts = [...this.statuses].map((key) =>
            this.host(this.peers.get(key)!),
          );
          this.statuses.clear();
          for (const listener of this.listeners)
            listener.changed(this.revision, hosts);
        },
        this.listeners.size ? 40 : 250,
      );
      this.publishTimer.unref?.();
    });
  }

  subscribe(listener: Listener, since: number) {
    if (this.closed) listener.close();
    else {
      this.listeners.add(listener);
      if (since < this.revision) listener.changed(this.revision, []);
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        clearTimeout(this.publishTimer);
        this.publishTimer = undefined;
        this.statuses.clear();
      }
    };
  }

  private async build() {
    const { manager, inbox, sources, relationships } = this.deps;
    const revision = this.revision;
    const authority = this.authority;
    const peers = [...this.peers.values()].map((peer) => ({
      host: this.host(peer),
      inbox: peer.inbox,
    }));
    const parents = localParents(manager.serverId, peers, relationships());
    const local = await readHostInbox(manager.serverId, sources, inbox, {
      additionalParentIds: parents,
    });
    const snapshot = mergeInbox(revision, local.inbox, peers);
    if (revision === this.revision && !this.closed)
      this.cached = {
        snapshot,
        localRevision: local.inbox.revision,
        until: Math.min(
          Date.now() + 15_000,
          local.nextTransitionAt ?? Infinity,
        ),
      };
    return { snapshot, authority };
  }

  async snapshot(): Promise<FleetInboxResponse> {
    const requested = this.revision;
    while (!this.closed) {
      // Work already admitted may finish across ordinary bus traffic. A
      // policy change or denial, however, invalidates even an in-flight read.
      for (const peer of this.peers.values())
        if (
          peer.inbox &&
          peer.access.expiresAt !== undefined &&
          peer.access.expiresAt <= Date.now()
        )
          this.expire(peer);
      const cache = this.cached;
      if (
        cache &&
        Date.now() < cache.until &&
        cache.localRevision === this.deps.inbox.revision
      )
        return cache.snapshot;
      this.reading ??= this.build().finally(() => {
        this.reading = undefined;
      });
      const { snapshot, authority } = await this.reading;
      if (
        !this.closed &&
        authority === this.authority &&
        snapshot.revision >= requested
      )
        return snapshot;
    }
    throw new CoreApiError(
      "controller_unavailable",
      "Fleet Inbox is closed",
      503,
    );
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.unsubscribeBus?.();
    for (const peer of this.peers.values()) peer.controller.abort();
    this.peers.clear();
    this.cached = undefined;
    clearTimeout(this.publishTimer);
    clearTimeout(this.expiryTimer);
    this.statuses.clear();
    for (const listener of this.listeners) listener.close();
    this.listeners.clear();
  }
}
