import type {
  GitWorktreeCoverage,
  RelaySubscribe,
  RelayUnsubscribe,
  UrlProjectId,
} from "@yep-anywhere/shared";
import { isUrlProjectId } from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { ProjectGlossarySubscriptionManager } from "../projects/projectGlossarySubscriptionManager.js";
import {
  type ProjectWorktreeSubscriptionManager,
  WorktreeMonitoringDisabledError,
} from "../projects/projectWorktreeSubscriptionManager.js";
import type {
  BrowserProfileService,
  ConnectedBrowsersService,
} from "../services/index.js";
import type { SessionQueuePersistenceService } from "../services/SessionQueuePersistenceService.js";
import {
  createActivitySubscription,
  createSessionSubscription,
} from "../subscriptions.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type {
  BusEvent,
  EventBus,
  FocusedSessionWatchManager,
} from "../watcher/index.js";
import { processFileFolderFor } from "../sessions/session-file-folder.js";
import type { ConnectionState, SendFn } from "./ws-relay-connection-state.js";

/**
 * Whether a limited connection may read a worktree's folder, which access to
 * the session does not settle. Absent for a reader of every folder.
 */
type MayReadFolder = (folderId: UrlProjectId) => Promise<boolean>;

/**
 * Handle a session subscription.
 * Subscribes to process events, computes augments, and forwards them as RelayEvent messages.
 */
async function handleSessionSubscribe(
  subscriptions: Map<string, () => void>,
  msg: RelaySubscribe,
  send: SendFn,
  supervisor: Supervisor,
  sessionQueuePersistenceService?: SessionQueuePersistenceService,
  resolveAbsoluteFilePaths?: (
    paths: readonly string[],
  ) => Promise<ReadonlySet<string>>,
  mayReadFolder?: MayReadFolder,
): Promise<void> {
  const { subscriptionId, sessionId } = msg;
  const wantsLiveDeltas = msg.wantsLiveDeltas !== false;
  const wantsLiveToolOutput = msg.wantsLiveToolOutput !== false;

  if (!sessionId) {
    send({
      type: "response",
      id: subscriptionId,
      status: 400,
      body: { error: "sessionId required for session channel" },
    });
    return;
  }

  const process = supervisor.getProcessForSession(sessionId);
  if (!process) {
    send({
      type: "response",
      id: subscriptionId,
      status: 404,
      body: { error: "No active process for session" },
    });
    return;
  }

  const sendEvent = (eventType: string, data: unknown, eventId: string) => {
    send({
      type: "event",
      subscriptionId,
      eventType,
      eventId,
      data,
    });
  };

  const sessionMetadataService = supervisor.getSessionMetadataService();
  // Settled before subscribing, because messages are then sent synchronously.
  const fileFolder =
    mayReadFolder &&
    (await processFileFolderFor(
      process,
      sessionMetadataService,
      mayReadFolder,
    ));
  const { cleanup } = createSessionSubscription(process, sendEvent, {
    wantsLiveDeltas,
    wantsLiveToolOutput,
    lastEventId: msg.lastEventId,
    sessionQueuePersistenceService,
    sessionMetadataService,
    resolveAbsoluteFilePaths,
    fileFolder,
    onError: (err) => {
      console.error("[WS Relay] Error in session subscription:", err);
    },
  });
  const cleanupPromptCacheKeepalive =
    supervisor.registerPromptCacheKeepaliveViewer(process);

  subscriptions.set(subscriptionId, () => {
    cleanupPromptCacheKeepalive();
    cleanup();
  });

  console.log(
    `[WS Relay] Subscribed to session ${sessionId} (${subscriptionId})`,
  );
}

/**
 * Handle an activity subscription.
 * Subscribes to event bus and forwards events as RelayEvent messages.
 */
export function handleActivitySubscribe(
  subscriptions: Map<string, () => void>,
  msg: RelaySubscribe,
  send: SendFn,
  eventBus: EventBus,
  connState: ConnectionState,
  connectedBrowsers?: ConnectedBrowsersService,
  browserProfileService?: BrowserProfileService,
  closeConnection?: () => void,
  /**
   * One activity event as this connection's identity may receive it, or null
   * when hidden. Absent means every event is delivered as is, which is the
   * single-superuser case.
   * See topics/limited-users.md § Delivery v1 — Authorization.
   */
  eventForViewer?: (event: BusEvent) => BusEvent | null,
): void {
  const { subscriptionId, browserProfileId, originMetadata } = msg;

  const releaseBrowserTabConnection = retainBrowserTabConnection(
    connState,
    browserProfileId,
    connectedBrowsers,
    closeConnection,
  );

  // Record origin metadata if available
  if (browserProfileService && browserProfileId && originMetadata) {
    browserProfileService
      .recordConnection(browserProfileId, originMetadata)
      .catch((err) => {
        console.warn(
          "[WS Relay] Failed to record browser profile origin:",
          err,
        );
      });
  }

  let eventId = 0;
  const sendEvent = (eventType: string, data: unknown) => {
    send({
      type: "event",
      subscriptionId,
      eventType,
      eventId: String(eventId++),
      data,
    });
  };

  const { cleanup } = createActivitySubscription(eventBus, sendEvent, {
    eventForSubscriber: eventForViewer,
    logLabel: subscriptionId,
    onError: (err) => {
      console.error("[WS Relay] Error in activity subscription:", err);
    },
  });

  subscriptions.set(subscriptionId, () => {
    cleanup();
    releaseBrowserTabConnection();
  });

  getLogger().debug(`[WS Relay] Subscribed to activity (${subscriptionId})`);
}

function retainBrowserTabConnection(
  connState: ConnectionState,
  browserProfileId: string | undefined,
  connectedBrowsers: ConnectedBrowsersService | undefined,
  closeConnection: (() => void) | undefined,
): () => void {
  if (!connectedBrowsers || !browserProfileId) return () => {};

  let registration = connState.browserTabConnection;
  if (!registration) {
    registration = {
      browserProfileId,
      connectionId: connectedBrowsers.connect(
        browserProfileId,
        "ws",
        closeConnection,
      ),
      activitySubscriptionCount: 0,
    };
    connState.browserTabConnection = registration;
  } else if (registration.browserProfileId !== browserProfileId) {
    console.warn(
      "[WS Relay] Ignoring a second browser profile on one WebSocket connection",
    );
    return () => {};
  }

  registration.activitySubscriptionCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (connState.browserTabConnection !== registration) return;
    registration.activitySubscriptionCount = Math.max(
      0,
      registration.activitySubscriptionCount - 1,
    );
    if (registration.activitySubscriptionCount > 0) return;
    connectedBrowsers.disconnect(registration.connectionId);
    connState.browserTabConnection = null;
  };
}

/**
 * Handle a focused session-watch subscription.
 * Subscribes to targeted file-change events for a single session file.
 */
export function handleSessionWatchSubscribe(
  subscriptions: Map<string, () => void>,
  msg: RelaySubscribe,
  send: SendFn,
  focusedSessionWatchManager?: FocusedSessionWatchManager,
): void {
  const { subscriptionId, sessionId, projectId, provider } = msg;

  if (!focusedSessionWatchManager) {
    send({
      type: "response",
      id: subscriptionId,
      status: 503,
      body: { error: "Session watch service unavailable" },
    });
    return;
  }

  if (!sessionId || !projectId) {
    send({
      type: "response",
      id: subscriptionId,
      status: 400,
      body: {
        error: "sessionId and projectId required for session-watch channel",
      },
    });
    return;
  }

  let eventId = 0;
  const sendEvent = (eventType: string, data: unknown) => {
    send({
      type: "event",
      subscriptionId,
      eventType,
      eventId: String(eventId++),
      data,
    });
  };

  sendEvent("connected", { timestamp: new Date().toISOString() });

  const heartbeatInterval = setInterval(() => {
    sendEvent("heartbeat", { timestamp: new Date().toISOString() });
  }, 30_000);

  const cleanupFocusedWatch = focusedSessionWatchManager.subscribe(
    {
      sessionId,
      projectId: projectId as UrlProjectId,
      providerHint: provider,
    },
    (event) => {
      sendEvent("session-watch-change", event);
    },
  );

  subscriptions.set(subscriptionId, () => {
    clearInterval(heartbeatInterval);
    cleanupFocusedWatch();
  });

  getLogger().debug(
    `[WS Relay] Subscribed to session-watch ${sessionId} (${subscriptionId})`,
  );
}

/** Subscribe to the complete glossary-path set and later changes for a project. */
export function handleGlossarySubscribe(
  subscriptions: Map<string, () => void>,
  msg: RelaySubscribe,
  send: SendFn,
  manager?: ProjectGlossarySubscriptionManager,
): void {
  const { subscriptionId, projectId } = msg;
  if (!manager) {
    send({
      type: "response",
      id: subscriptionId,
      status: 503,
      body: { error: "Glossary subscription service unavailable" },
    });
    return;
  }
  if (!projectId || !isUrlProjectId(projectId)) {
    send({
      type: "response",
      id: subscriptionId,
      status: 400,
      body: { error: "Valid projectId required for glossary channel" },
    });
    return;
  }

  let eventId = 0;
  let opened = false;
  let cancelled = false;
  let heartbeatInterval: NodeJS.Timeout | null = null;
  let release: (() => void) | null = null;
  const buffered: Array<{ eventType: string; data: unknown }> = [];
  const sendEvent = (eventType: string, data: unknown) => {
    if (!opened) {
      buffered.push({ eventType, data });
      return;
    }
    send({
      type: "event",
      subscriptionId,
      eventType,
      eventId: String(eventId++),
      data,
    });
  };

  const cleanup = () => {
    cancelled = true;
    if (heartbeatInterval) clearInterval(heartbeatInterval);
    heartbeatInterval = null;
    release?.();
    release = null;
  };
  subscriptions.set(subscriptionId, cleanup);

  const fail = (error: unknown) => {
    const ownsSubscription = subscriptions.get(subscriptionId) === cleanup;
    if (ownsSubscription) subscriptions.delete(subscriptionId);
    const shouldReport = !cancelled && ownsSubscription;
    cancelled = true;
    release?.();
    release = null;
    if (!shouldReport) return;
    try {
      send({
        type: "response",
        id: subscriptionId,
        status:
          error instanceof Error && error.message === "Project not found"
            ? 404
            : 500,
        body: {
          error:
            error instanceof Error
              ? error.message
              : "Glossary subscription failed",
        },
      });
    } catch (sendError) {
      getLogger().warn(
        { error: sendError, subscriptionId },
        "[WS Relay] Failed to send glossary subscription error",
      );
    }
  };
  const open = () => {
    if (cancelled || subscriptions.get(subscriptionId) !== cleanup) {
      cancelled = true;
      release?.();
      release = null;
      return;
    }

    opened = true;
    send({
      type: "event",
      subscriptionId,
      eventType: "connected",
      eventId: String(eventId++),
      data: { timestamp: new Date().toISOString() },
    });
    for (const event of buffered) sendEvent(event.eventType, event.data);
    heartbeatInterval = setInterval(() => {
      sendEvent("heartbeat", { timestamp: new Date().toISOString() });
    }, 30_000);
    getLogger().debug(
      `[WS Relay] Subscribed to glossary project=${projectId} (${subscriptionId})`,
    );
  };

  try {
    const subscription = manager.subscribe(projectId, (event) => {
      sendEvent(event.type, event);
    });
    release = subscription.release;
    void subscription.ready.then(open).catch(fail);
  } catch (error) {
    fail(error);
  }
}

const MAX_WORKTREE_EXPANDED_PREFIXES = 256;
const MAX_WORKTREE_PREFIX_LENGTH = 4_096;

function parseExpandedPrefixes(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_WORKTREE_EXPANDED_PREFIXES) {
    return null;
  }

  const prefixes = new Set<string>();
  for (const candidate of value) {
    if (typeof candidate !== "string") return null;
    if (candidate === "") continue;
    if (
      candidate.length > MAX_WORKTREE_PREFIX_LENGTH ||
      candidate.startsWith("/") ||
      candidate.includes("\\") ||
      candidate.includes("\0")
    ) {
      return null;
    }
    const segments = candidate.split("/");
    if (
      segments.some(
        (segment) =>
          segment === "" ||
          segment === "." ||
          segment === ".." ||
          segment.toLowerCase() === ".git",
      ) ||
      /^[a-z]:$/iu.test(segments[0] ?? "")
    ) {
      return null;
    }
    for (let length = 1; length <= segments.length; length += 1) {
      prefixes.add(segments.slice(0, length).join("/"));
      if (prefixes.size > MAX_WORKTREE_EXPANDED_PREFIXES) return null;
    }
  }
  return [...prefixes].sort((left, right) => {
    const depth = left.split("/").length - right.split("/").length;
    return depth !== 0 ? depth : left < right ? -1 : left > right ? 1 : 0;
  });
}

function parseWorktreeCoverage(value: unknown): GitWorktreeCoverage | null {
  if (!value || typeof value !== "object") return null;
  const coverage = value as {
    tracked?: unknown;
    untracked?: unknown;
    ignored?: unknown;
    expandedPrefixes?: unknown;
    filesystemScan?: unknown;
  };
  const expandedPrefixes = parseExpandedPrefixes(coverage.expandedPrefixes);
  const filesystemScan = coverage.filesystemScan;
  return typeof coverage.tracked === "boolean" &&
    typeof coverage.untracked === "boolean" &&
    typeof coverage.ignored === "boolean" &&
    expandedPrefixes !== null &&
    (filesystemScan === undefined ||
      (expandedPrefixes !== undefined &&
        (filesystemScan === "bounded" || filesystemScan === "complete")))
    ? {
        tracked: coverage.tracked,
        untracked: coverage.untracked,
        ignored: coverage.ignored,
        ...(expandedPrefixes === undefined ? {} : { expandedPrefixes }),
        ...(filesystemScan === undefined ? {} : { filesystemScan }),
      }
    : null;
}

/** Subscribe to one maintained worktree snapshot and its revisioned deltas. */
export function handleWorktreeSubscribe(
  subscriptions: Map<string, () => void>,
  msg: RelaySubscribe,
  send: SendFn,
  manager?: ProjectWorktreeSubscriptionManager,
): void {
  const { subscriptionId, projectId } = msg;
  const coverage = parseWorktreeCoverage(msg.coverage);
  if (!manager) {
    send({
      type: "response",
      id: subscriptionId,
      status: 503,
      body: { error: "Worktree subscription service unavailable" },
    });
    return;
  }
  if (manager.isEnabled?.() === false) {
    send({
      type: "response",
      id: subscriptionId,
      status: 503,
      body: { error: "Live worktree monitoring is disabled" },
    });
    return;
  }
  if (!projectId || !isUrlProjectId(projectId)) {
    send({
      type: "response",
      id: subscriptionId,
      status: 400,
      body: { error: "Valid projectId required for worktree channel" },
    });
    return;
  }
  if (!coverage) {
    send({
      type: "response",
      id: subscriptionId,
      status: 400,
      body: { error: "Valid coverage required for worktree channel" },
    });
    return;
  }

  let eventId = 0;
  let opened = false;
  let cancelled = false;
  let heartbeatInterval: NodeJS.Timeout | null = null;
  let release: (() => void) | null = null;
  const buffered: Array<{ eventType: string; data: unknown }> = [];
  const sendEvent = (eventType: string, data: unknown) => {
    if (!opened) {
      buffered.push({ eventType, data });
      return;
    }
    send({
      type: "event",
      subscriptionId,
      eventType,
      eventId: String(eventId++),
      data,
    });
  };

  const cleanup = () => {
    cancelled = true;
    if (heartbeatInterval) clearInterval(heartbeatInterval);
    heartbeatInterval = null;
    release?.();
    release = null;
  };
  subscriptions.set(subscriptionId, cleanup);

  const fail = (error: unknown) => {
    const ownsSubscription = subscriptions.get(subscriptionId) === cleanup;
    if (ownsSubscription) subscriptions.delete(subscriptionId);
    const shouldReport = !cancelled && ownsSubscription;
    cleanup();
    if (!shouldReport) return;
    try {
      send({
        type: "response",
        id: subscriptionId,
        status:
          error instanceof WorktreeMonitoringDisabledError
            ? 503
            : error instanceof Error && error.message === "Project not found"
              ? 404
              : 500,
        body: {
          error:
            error instanceof Error
              ? error.message
              : "Worktree subscription failed",
        },
      });
    } catch (sendError) {
      getLogger().warn(
        { error: sendError, subscriptionId },
        "[WS Relay] Failed to send worktree subscription error",
      );
    }
  };
  const open = () => {
    if (cancelled || subscriptions.get(subscriptionId) !== cleanup) {
      cleanup();
      return;
    }

    opened = true;
    send({
      type: "event",
      subscriptionId,
      eventType: "connected",
      eventId: String(eventId++),
      data: { timestamp: new Date().toISOString() },
    });
    for (const event of buffered) sendEvent(event.eventType, event.data);
    heartbeatInterval = setInterval(() => {
      sendEvent("heartbeat", { timestamp: new Date().toISOString() });
    }, 30_000);
    getLogger().debug(
      `[WS Relay] Subscribed to worktree project=${projectId} (${subscriptionId})`,
    );
  };

  try {
    const subscription = manager.subscribe(projectId, coverage, (event) => {
      sendEvent(event.type, event);
    });
    release = subscription.release;
    void subscription.ready.then(open).catch(fail);
  } catch (error) {
    fail(error);
  }
}

/**
 * Handle a subscribe message.
 */
export function handleSubscribe(
  subscriptions: Map<string, () => void>,
  msg: RelaySubscribe,
  send: SendFn,
  supervisor: Supervisor,
  sessionQueuePersistenceService: SessionQueuePersistenceService | undefined,
  eventBus: EventBus,
  connState: ConnectionState,
  focusedSessionWatchManager?: FocusedSessionWatchManager,
  projectGlossarySubscriptionManager?: ProjectGlossarySubscriptionManager,
  projectWorktreeSubscriptionManager?: ProjectWorktreeSubscriptionManager,
  connectedBrowsers?: ConnectedBrowsersService,
  browserProfileService?: BrowserProfileService,
  closeConnection?: () => void,
  resolveAbsoluteFilePaths?: (
    paths: readonly string[],
  ) => Promise<ReadonlySet<string>>,
  activityEventForViewer?: (event: BusEvent) => BusEvent | null,
  mayReadFolder?: MayReadFolder,
): void | Promise<void> {
  const { subscriptionId, channel } = msg;

  if (subscriptions.has(subscriptionId)) {
    send({
      type: "response",
      id: subscriptionId,
      status: 400,
      body: { error: "Subscription ID already in use" },
    });
    return;
  }

  switch (channel) {
    case "session":
      return handleSessionSubscribe(
        subscriptions,
        msg,
        send,
        supervisor,
        sessionQueuePersistenceService,
        resolveAbsoluteFilePaths,
        mayReadFolder,
      );

    case "activity":
      handleActivitySubscribe(
        subscriptions,
        msg,
        send,
        eventBus,
        connState,
        connectedBrowsers,
        browserProfileService,
        closeConnection,
        activityEventForViewer,
      );
      break;

    case "session-watch":
      handleSessionWatchSubscribe(
        subscriptions,
        msg,
        send,
        focusedSessionWatchManager,
      );
      break;

    case "glossary":
      handleGlossarySubscribe(
        subscriptions,
        msg,
        send,
        projectGlossarySubscriptionManager,
      );
      break;

    case "worktree":
      handleWorktreeSubscribe(
        subscriptions,
        msg,
        send,
        projectWorktreeSubscriptionManager,
      );
      break;

    default:
      send({
        type: "response",
        id: subscriptionId,
        status: 400,
        body: { error: `Unknown channel: ${channel}` },
      });
  }
}

/**
 * Handle an unsubscribe message.
 */
export function handleUnsubscribe(
  subscriptions: Map<string, () => void>,
  msg: RelayUnsubscribe,
): void {
  const { subscriptionId } = msg;
  const cleanup = subscriptions.get(subscriptionId);
  if (cleanup) {
    cleanup();
    subscriptions.delete(subscriptionId);
    getLogger().debug(`[WS Relay] Unsubscribed (${subscriptionId})`);
  }
}

/**
 * Clean up subscriptions on connection close.
 */
export function cleanupSubscriptions(
  subscriptions: Map<string, () => void>,
): void {
  for (const [id, cleanup] of subscriptions) {
    try {
      cleanup();
    } catch (err) {
      console.error(`[WS Relay] Error cleaning up subscription ${id}:`, err);
    }
  }
  subscriptions.clear();
}
