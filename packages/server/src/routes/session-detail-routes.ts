import { principalFor } from "../auth/limitedLaunchPolicy.js";
import { isLimitedRequest } from "../auth/principal.js";
import { createdSessionParentField } from "../sessions/created-session-parent-read.js";
import type { Context, Hono } from "hono";
import { performance } from "node:perf_hooks";
import {
  type InputRequest,
  type NativeSessionRef,
  type ProviderChildSessionSummary,
  type ProviderName,
  type ProviderRuntimeStatus,
  type SessionEffectiveModelSettings,
  type UrlProjectId,
  isUrlProjectId,
  nativeViewerFields,
  withKnownGoal,
} from "@yep-anywhere/shared";
import { isRealUserTurn } from "@yep-anywhere/shared/transcript/messageProjection";
import { getLogger } from "../logging/logger.js";
import { antigravityOwnerContextUsage } from "../sdk/providers/antigravity-owners.js";
import type { ToolResultMediaStore } from "../media/ToolResultMediaStore.js";
import type {
  SessionMetadata,
  SessionMetadataService,
} from "../metadata/index.js";
import {
  goalCommandOf,
  nonHumanUserTurnField,
} from "../metadata/SessionMetadataService.js";
import type { NotificationService } from "../notifications/index.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { getStaticSlashCommandsForProvider } from "../sdk/providers/staticSlashCommands.js";
import type { ClearloopService } from "../services/ClearloopService.js";
import type { ModelInfoService } from "../services/ModelInfoService.js";
import type { SessionQueuePersistenceService } from "../services/SessionQueuePersistenceService.js";
import { readAntigravityLatestTerminalStatus } from "../sessions/antigravity-runtime-status.js";
import { readCodexHardwareKeyStatus } from "../sessions/codex-hardware-key-status.js";
import type { NestedHarnessRelationshipService } from "../sessions/NestedHarnessRelationshipService.js";
import { sliceAfterMessageIdWithMatch } from "../sessions/pagination.js";
import {
  projectProviderChildren,
  resolveProviderChildSessions,
} from "../sessions/provider-child-sessions.js";
import {
  applyRecapOverlayToSummary,
  applySessionOverlaysToSession,
  getEffectiveProviderUpdatedAt,
  hasEquivalentRecapMessage,
  hasUnreadProviderContent,
  latestRecapMessage,
  mergeSessionOverlayMessages,
} from "../sessions/recap-overlays.js";
import { confirmCreationFromHistory } from "../sessions/creation-history-evidence.js";
import {
  creationStatusForSession,
  savedCreationView,
} from "../sessions/session-creation-view.js";
import { sessionOwnershipFromProcess } from "../sessions/session-runtime-overlay.js";
import type {
  SessionIdentity,
  SessionIdentityLookup,
} from "../sessions/SessionIdentityStore.js";
import type { LoadedSession } from "../sessions/types.js";
import type { ExternalSessionTracker } from "../supervisor/ExternalSessionTracker.js";
import type { Process } from "../supervisor/Process.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { Message, Project, Session } from "../supervisor/types.js";
import { messageId } from "./session-message-id.js";
import type { SessionProviderResolutionDeps } from "./session-provider-resolution.js";
import { sessionQueueSummaries } from "./session-queue-summaries.js";
import { recentSupportedCommands } from "./recent-slash-commands.js";
import { sharedConcurrentGet } from "./shared-concurrent-get.js";
import {
  mergeSessionDetailRecords,
  projectDurableSessionMessages,
  projectLiveSessionMessages,
  type SessionDetailProjectionContext,
} from "./session-detail-projection.js";
import {
  createProviderSessionLoader,
  normalizeLoadedSession,
  savedSessionProvider,
  sessionStateReadOptions,
  withTaskListSnapshots,
} from "./session-detail-source.js";
import {
  type DurableSessionOverlayMessage,
  selectSessionDetailWindow,
} from "./session-detail-window.js";
import {
  parseSessionDetailQuery,
  type SessionDetailQuery,
  sessionDetailWindowReadOptions,
} from "./session-detail-query.js";
import {
  type SessionDetailPhaseMarks,
  sessionDetailServerTiming,
  sessionDetailTimings,
  warnAboutCostlySessionDetail,
} from "./session-detail-timing.js";
import { registerSessionHydrationRoute } from "./session-hydration-routes.js";
import { extractContextUsageFromSDKMessages } from "./session-sdk-history.js";

export function effectiveModelSettingsFromMetadata(
  metadata: SessionMetadata | undefined,
): SessionEffectiveModelSettings | undefined {
  const settings = metadata?.effectiveLaunchSettings;
  if (!settings)
    return metadata?.routerBinding?.provider === "antigravity" &&
      metadata.requestedModel
      ? {
          requestedModel: metadata.requestedModel,
          thinking: null,
          effort: metadata.requestedEffort ?? null,
        }
      : undefined;

  return {
    requestedModel: settings.requestedModel,
    thinking: settings.thinking,
    effort: settings.effort,
  };
}

export async function getSessionSlashCommands(
  process: Process | undefined,
  provider: ProviderName | undefined,
  metadata: SessionMetadata | undefined,
  /** "recent" serves a polled read without waiting on the provider. */
  freshness: "fresh" | "recent" = "fresh",
) {
  let commands = getStaticSlashCommandsForProvider(provider);
  if (process?.supportsDynamicCommands) {
    try {
      commands =
        (await (freshness === "recent"
          ? recentSupportedCommands(process)
          : process.supportedCommands())) ?? commands;
    } catch (error) {
      getLogger().warn(
        {
          event: "session_dynamic_commands_unavailable",
          sessionId: process.sessionId,
          processId: process.id,
          provider,
          error: error instanceof Error ? error.message : String(error),
        },
        "Falling back to static commands for session read",
      );
    }
  }
  // A stopped session has no provider to ask, so the last observed goal stands
  // in for live state.
  return withKnownGoal(commands, goalCommandOf(metadata));
}

function findDurableOverlayCursor(
  afterMessageId: string | undefined,
  overlays: readonly DurableSessionOverlayMessage[],
): DurableSessionOverlayMessage | undefined {
  if (!afterMessageId) {
    return undefined;
  }
  return overlays.find(
    (overlay) =>
      overlay.uuid === afterMessageId || overlay.id === afterMessageId,
  );
}

function sliceAfterDurableOverlayCursor(params: {
  messages: Message[];
  overlay: DurableSessionOverlayMessage;
  cursorId: string;
}): { messages: Message[]; found: boolean } {
  const index = params.messages.findIndex((message) => {
    const id = messageId(message);
    return (
      id === params.cursorId ||
      id === params.overlay.uuid ||
      id === params.overlay.id ||
      (params.overlay.type === "system" &&
        params.overlay.subtype === "away_summary" &&
        hasEquivalentRecapMessage([message], params.overlay))
    );
  });
  if (index < 0) {
    return { messages: params.messages, found: false };
  }
  return { messages: params.messages.slice(index + 1), found: true };
}

function completedPublicShareMessageCount(options: {
  messages: Message[];
  process?: Process;
  sourceIsExternal: boolean;
  sourceUpdatedAt: string;
  hasDurableHistory: boolean;
}): number {
  const { messages, process } = options;
  // A row still streaming leaves its turn incomplete, even if the process
  // went idle after the read that returned it.
  const streaming = messages.findIndex(
    (message) => (message as { _isStreaming?: unknown })._isStreaming === true,
  );
  if (streaming >= 0) {
    for (let index = streaming; index >= 0; index -= 1)
      if (isRealUserTurn(messages[index]!)) return index;
    return 0;
  }
  const sourceIsBusy =
    options.sourceIsExternal ||
    process?.state.type === "in-turn" ||
    process?.state.type === "waiting-input";
  if (!sourceIsBusy) {
    return messages.length;
  }

  // Replay-only messages are a live catch-up buffer, not a durable completed
  // turn. Before the provider creates its transcript, the stable prefix is
  // therefore empty.
  if (!options.hasDurableHistory) {
    return 0;
  }

  // A newly resumed process can be active before its first input reaches the
  // existing transcript. In that window, every persisted row predates the
  // active turn and is already safe to capture.
  const sourceUpdatedAt = Date.parse(options.sourceUpdatedAt);
  if (
    process &&
    !Number.isNaN(sourceUpdatedAt) &&
    sourceUpdatedAt < process.startedAt.getTime()
  ) {
    return messages.length;
  }

  // Provider transcripts are append-only within a turn. While a source is
  // busy, the latest user-authored request begins the only incomplete suffix;
  // retaining everything before it captures every completed turn.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && isRealUserTurn(message)) {
      return index;
    }
  }
  return 0;
}

interface ResolvedSessionProjects {
  transcriptProject: Project;
  transcriptProjectId: UrlProjectId;
  workingProject: Project;
  workingProjectId: UrlProjectId;
  identityLookup: SessionIdentityLookup;
}

/** The project routing a session-detail read resolved for its request. */
type SessionProjectRouting =
  | { error: string; status: 404 }
  | {
      redirectProjectId: UrlProjectId;
    }
  | ResolvedSessionProjects;

/**
 * Route-factory closures the session-detail reads share with routes that stay
 * in `createSessionsRoutes`; passed in rather than imported back.
 */
export interface SessionDetailRouting {
  resolveSessionProjectRouting: (
    requestProjectId: UrlProjectId,
    sessionId: string,
  ) => Promise<SessionProjectRouting>;
  buildSessionProjectRedirectPath: (
    canonicalProjectId: UrlProjectId,
    sessionId: string,
    suffix: string,
    requestUrl: string,
  ) => string;
  getGrokNativeProjectId: (
    sessionId: string,
    currentProjectId: UrlProjectId,
  ) => Promise<UrlProjectId | null>;
  buildGrokNativeRedirectPath: (
    canonicalProjectId: UrlProjectId,
    sessionId: string,
    suffix: "" | "/metadata",
    requestUrl: string,
  ) => string;
  rewindRecordIdsFor: (sessionId: string) => string[] | undefined;
  storedIdentityFor: (sessionId: string) => SessionIdentity | undefined;
}

/** The `SessionsDeps` fields the session-detail reads use. */
export interface SessionDetailRouteDeps extends SessionProviderResolutionDeps {
  supervisor: Supervisor;
  scanner: ProjectScanner;
  harnessRelationships?: Pick<
    NestedHarnessRelationshipService,
    "observeTranscript"
  >;
  onIssueWindow?: (
    source: { sessionId: string; projectId: string },
    messages: readonly Message[],
  ) => void;
  externalTracker?: ExternalSessionTracker;
  notificationService?: NotificationService;
  sessionMetadataService?: SessionMetadataService;
  modelInfoService?: ModelInfoService;
  sessionQueuePersistenceService?: SessionQueuePersistenceService;
  clearloopService?: ClearloopService;
  toolResultMediaStore?: ToolResultMediaStore;
  persistedAugmentDelayMs?: number;
  resolveAbsoluteFilePaths?: (
    paths: readonly string[],
  ) => Promise<ReadonlySet<string>>;
}

type SessionDetailContext = Context<
  Record<string, never>,
  "/projects/:projectId/sessions/:sessionId"
>;

type LoadedProviderSession = Awaited<
  ReturnType<ReturnType<typeof createProviderSessionLoader>>
>;

/** What both the live and the transcript-backed answers are built from. */
interface SessionDetailRead {
  c: SessionDetailContext;
  deps: SessionDetailRouteDeps;
  routing: SessionDetailRouting;
  query: SessionDetailQuery;
  sessionId: string;
  projects: ResolvedSessionProjects;
  process: Process | undefined;
  overlays: SessionOverlayRows;
  ownership: ReturnType<typeof sessionOwnershipFromProcess>;
  /** Response fields every answer carries unchanged. */
  liveState: {
    providerRuntimeStatus: ProviderRuntimeStatus;
    pendingInputRequest: InputRequest | null;
    slashCommands: Awaited<ReturnType<typeof getSessionSlashCommands>>;
  };
  deferredMessages: ReturnType<typeof sessionQueueSummaries>;
  relationshipFields: {
    providerChildren?: ProviderChildSessionSummary[];
    createdBySessionId?: string;
  };
  projectionContext: (provider: ProviderName) => SessionDetailProjectionContext;
}

function readRecapOverlays(
  service: SessionMetadataService | undefined,
  sessionId: string,
) {
  return {
    recapMessages: service?.getRecapMessages?.(sessionId) ?? [],
    syntheticDoneMessages: service?.getSyntheticDoneMessages?.(sessionId) ?? [],
  };
}

function readSessionOverlays(
  service: SessionMetadataService | undefined,
  sessionId: string,
) {
  return {
    ...readRecapOverlays(service, sessionId),
    localCommandMessages: service?.getLocalCommandMessages?.(sessionId) ?? [],
  };
}

type SessionOverlayRows = ReturnType<typeof readSessionOverlays>;

/** The saved creation of a session whose provider has no transcript to read. */
function savedCreationResponse(
  c: SessionDetailContext,
  deps: SessionDetailRouteDeps,
  projects: ResolvedSessionProjects,
  trimmedView: SessionDetailQuery["trimmedView"],
  missingNativeTranscript = false,
): Response | undefined {
  if (projects.identityLookup.kind !== "stored") return undefined;
  const saved = savedCreationView(
    deps.sessionMetadataService,
    projects.identityLookup.identity,
    projects.workingProjectId,
    deps.signal,
    missingNativeTranscript,
  );
  if (!saved) return undefined;
  return c.json({
    ...saved,
    messages: [],
    transcriptSnapshotUpdatedAt: "",
    ...(trimmedView ? { view: trimmedView } : {}),
  });
}

/** Lets the harness index learn relationships from a complete Claude read. */
function observeHarnessTranscript(
  service: SessionDetailRouteDeps["harnessRelationships"],
  { session: loaded, identity }: LoadedProviderSession,
  projectPath: string,
): void {
  if (
    !loaded ||
    !identity ||
    loaded.committedEntries === undefined ||
    loaded.transcriptSourceVersion === undefined
  )
    return;
  const indexedHistoryRows =
    loaded.harnessHistorySource ?? loaded.harnessHistoryRows?.deref();
  if (!indexedHistoryRows && (loaded.readWindow || loaded.projectedMessages))
    return;
  if (
    loaded.data.provider !== "claude" &&
    loaded.data.provider !== "claude-gateway" &&
    loaded.data.provider !== "claude-ollama"
  )
    return;
  service?.observeTranscript(
    {
      sessionId: identity.sessionId,
      provider: identity.provider,
      projectPath,
    },
    indexedHistoryRows ?? loaded.data.session.messages,
    loaded.committedEntries,
    loaded.transcriptSourceVersion,
  );
}

/**
 * A live process's status, else the terminal status the provider's own files
 * keep once its process stops.
 */
async function readProviderRuntimeStatus(
  supervisor: Supervisor,
  sessionId: string,
  process: Process | undefined,
  /** Absent for a public share, which reads no stored status. */
  native: NativeSessionRef | undefined,
  provider: ProviderName | undefined,
): Promise<ProviderRuntimeStatus> {
  const live =
    supervisor.getProviderRuntimeStatusForSession?.(sessionId) ??
    process?.getProviderRuntimeStatus();
  if (live) return live;
  if (!native || (process && process.state.type !== "idle")) return null;
  if (provider === "codex") return readCodexHardwareKeyStatus(native);
  if (provider === "antigravity")
    return readAntigravityLatestTerminalStatus(native);
  return null;
}

/** The session's provider children, and the session that created it. */
async function readRelationshipFields(
  c: SessionDetailContext,
  deps: SessionDetailRouteDeps,
  sessionId: string,
  process: Process | undefined,
  source: LoadedProviderSession["nativeSource"],
  publicShare: boolean,
): Promise<SessionDetailRead["relationshipFields"]> {
  const providerChildren = projectProviderChildren(
    await resolveProviderChildSessions(
      source?.reader,
      source?.nativeSessionId ?? sessionId,
      "fresh",
      deps.providerChildRelationships && source?.native
        ? {
            service: deps.providerChildRelationships,
            native: source.native,
            publicSessionId: sessionId,
          }
        : undefined,
    ),
    sessionId,
    publicShare ? undefined : process,
  );
  return {
    ...(providerChildren ? { providerChildren } : {}),
    ...(publicShare
      ? {}
      : createdSessionParentField(
          deps.providerChildRelationships,
          principalFor(c),
          sessionId,
        )),
  };
}

/** Session fields YA stores itself, over what the transcript recorded. */
function storedSessionFields(
  { deps, routing, sessionId }: SessionDetailRead,
  metadata: SessionMetadata | undefined,
  transcript?: Session,
) {
  return {
    customTitle: metadata?.customTitle,
    isArchived: metadata?.isArchived,
    isStarred: metadata?.isStarred,
    clearloop: deps.clearloopService?.getBadge(sessionId),
    rewindRecordIds: routing.rewindRecordIdsFor(sessionId),
    parentSessionId: metadata?.parentSessionId ?? transcript?.parentSessionId,
    parentSessionKind:
      metadata?.parentSessionKind ?? transcript?.parentSessionKind,
    forkedFromSessionId:
      metadata?.forkedFromSessionId ?? transcript?.forkedFromSessionId,
    creationProvenance: metadata?.creationProvenance,
    labels: metadata?.labels,
    inboxVisibility: metadata?.inboxVisibility,
    creation: creationStatusForSession(
      deps.sessionMetadataService,
      sessionId,
      deps.signal,
    ),
    routerBinding: metadata?.routerBinding,
    sandboxLevel: metadata?.sandboxLevel,
    sandboxNetworkFirewall: metadata?.sandboxNetworkFirewall,
    initialPrompt: metadata?.initialPrompt ?? transcript?.fullTitle,
    ...nativeViewerFields(routing.storedIdentityFor(sessionId)?.native),
    wakeTurnsEnabled: metadata?.wakeTurnsEnabled,
    promptSuggestionMode: metadata?.promptSuggestionMode,
    recapAfterSeconds: metadata?.recapAfterSeconds,
    workingProjectId: metadata?.workingProjectId,
    transcriptProjectId: metadata?.transcriptProjectId,
    transcriptDisplayObjects: metadata?.transcriptDisplayObjects,
  };
}

/** How much of a share's full history is safe to capture, when asked. */
function publicShareCaptureField(
  query: SessionDetailQuery,
  options: Parameters<typeof completedPublicShareMessageCount>[0],
) {
  if (!query.publicShare || !query.fullHistory) return {};
  return {
    publicShareCapture: {
      completedMessageCount: completedPublicShareMessageCount(options),
    },
  };
}

function liveContextUsage(
  { deps, routing, sessionId }: SessionDetailRead,
  process: Process,
  sdkMessages: ReturnType<Process["getMessageHistory"]>,
) {
  // Use process.contextWindow (captured from result messages) as primary source
  const modelInfo = deps.modelInfoService;
  const sdkContextWindow = process.contextWindow;
  const storedNative = routing.storedIdentityFor(sessionId)?.native;
  const liveAntigravityUsage =
    process.provider === "antigravity" && storedNative
      ? antigravityOwnerContextUsage(storedNative.storageScope, storedNative.id)
      : undefined;
  let contextWindowFor:
    | Parameters<typeof extractContextUsageFromSDKMessages>[3]
    | undefined;
  if (sdkContextWindow) {
    contextWindowFor = () => sdkContextWindow;
  } else if (modelInfo) {
    contextWindowFor = (model, provider) =>
      modelInfo.getContextWindow(model, provider);
  }
  // (Durable recording happens at the observation point in Process via
  // onContextWindowObserved, not as a side effect of this GET.)
  return (
    extractContextUsageFromSDKMessages(
      sdkMessages,
      process.resolvedModel,
      process.provider,
      contextWindowFor,
    ) ?? liveAntigravityUsage
  );
}

/** Answers from an owned process whose transcript does not exist yet. */
async function liveSessionResponse(
  read: SessionDetailRead,
  process: Process,
): Promise<Response> {
  const { c, deps, query, sessionId, ownership, deferredMessages } = read;
  const sdkMessages = process.getMessageHistory();
  const transcriptSnapshotUpdatedAt =
    process.lastProviderContentTime?.toISOString() ??
    process.startedAt.toISOString();
  const { messages: processMessages } = await projectLiveSessionMessages(
    sdkMessages,
    read.projectionContext(process.provider),
    query.trimmedView ?? "full",
  );
  const contextUsage = liveContextUsage(read, process, sdkMessages);
  // Get metadata even for new sessions (in case it was set before file was written)
  const metadata = deps.sessionMetadataService?.getMetadata(sessionId);
  // Read again: a recap may have landed while the messages were projected.
  const { recapMessages, syntheticDoneMessages } = readRecapOverlays(
    deps.sessionMetadataService,
    sessionId,
  );
  const messages = mergeSessionOverlayMessages(
    processMessages,
    recapMessages,
    syntheticDoneMessages,
    read.overlays.localCommandMessages,
  );
  const lastSeenEntry = deps.notificationService?.getLastSeen(sessionId);
  const updatedAt =
    latestRecapMessage(recapMessages)?.timestamp ?? new Date().toISOString();
  const shareCapture = publicShareCaptureField(query, {
    messages,
    process,
    sourceIsExternal: false,
    sourceUpdatedAt: updatedAt,
    hasDurableHistory: false,
  });
  const hasUnread = deps.notificationService?.hasUnread(sessionId, updatedAt);
  return c.json({
    session: {
      id: sessionId,
      projectId: read.projects.workingProjectId,
      title: null,
      createdAt: new Date().toISOString(),
      updatedAt,
      messageCount: processMessages.length,
      ownership,
      nonHumanUserTurn: nonHumanUserTurnField(
        deps.sessionMetadataService,
        sessionId,
      ),
      ...storedSessionFields(read, metadata),
      lastSeenAt: lastSeenEntry?.timestamp,
      hasUnread,
      provider: process.provider,
      model: process.resolvedModel,
      effectiveModelSettings: effectiveModelSettingsFromMetadata(metadata),
      effectiveLaunchSettings: metadata?.effectiveLaunchSettings,
      contextUsage,
      ...read.relationshipFields,
    },
    ...(query.trimmedView ? { view: query.trimmedView } : {}),
    messages,
    transcriptSnapshotUpdatedAt,
    ownership,
    ...read.liveState,
    ...shareCapture,
    ...(deferredMessages.length > 0 ? { deferredMessages } : {}),
  });
}

/** Answers for a session with neither a transcript nor an owned process. */
async function missingSessionResponse(
  read: SessionDetailRead,
  requestProjectId: UrlProjectId,
  resolvedIdentity: SessionIdentity | undefined,
): Promise<Response> {
  const { c, deps, routing, query, sessionId, projects } = read;
  const saved = savedCreationResponse(
    c,
    deps,
    projects,
    query.trimmedView,
    true,
  );
  if (saved) return saved;
  const canonicalProjectId = resolvedIdentity
    ? null
    : await routing.getGrokNativeProjectId(sessionId, requestProjectId);
  if (canonicalProjectId) {
    return c.redirect(
      routing.buildGrokNativeRedirectPath(
        canonicalProjectId,
        sessionId,
        "",
        c.req.url,
      ),
      307,
    );
  }
  return c.json({ error: "Session not found" }, 404);
}

/** Adds YA's own rows, then re-cuts a catch-up anchored on one of them. */
function overlaySessionRows(
  session: Session,
  { recapMessages, syntheticDoneMessages }: SessionOverlayRows,
  query: SessionDetailQuery,
  overlayAnchor: DurableSessionOverlayMessage | undefined,
): { session: Session; anchorFound?: boolean } {
  if (query.beforeMessageId)
    return { session: applyRecapOverlayToSummary(session, recapMessages) };
  const overlaid = applySessionOverlaysToSession(
    session,
    recapMessages,
    syntheticDoneMessages,
  );
  if (!overlayAnchor || !query.afterMessageId) return { session: overlaid };
  const sliced = sliceAfterDurableOverlayCursor({
    messages: overlaid.messages,
    overlay: overlayAnchor,
    cursorId: query.afterMessageId,
  });
  return {
    session: { ...overlaid, messages: sliced.messages },
    anchorFound: sliced.found,
  };
}

/**
 * Override context usage with SDK-reported context window from live process.
 * The reader uses hardcoded defaults; the process captures the real value at
 * runtime. A live Antigravity owner already pairs each ACP `used` reading with
 * its exact `size`. Durable recording happens at the observation point in
 * Process via onContextWindowObserved; this only overrides the displayed value.
 */
function displayedContextUsage(
  contextUsage: Session["contextUsage"],
  process: Process | undefined,
  native: NativeSessionRef | undefined,
): Session["contextUsage"] {
  const contextWindow = process?.contextWindow;
  if (!contextWindow || !contextUsage) return contextUsage;
  if (
    process.provider === "antigravity" &&
    native !== undefined &&
    antigravityOwnerContextUsage(native.storageScope, native.id) !== undefined
  )
    return contextUsage;
  return {
    ...contextUsage,
    percentage: Math.round((contextUsage.inputTokens / contextWindow) * 100),
    contextWindow,
  };
}

/** The transcript-backed read's inputs, with when each phase of it ended. */
interface DurableSessionRead {
  session: Session;
  loadedSession: LoadedSession;
  native: NativeSessionRef | undefined;
  overlayCursor: DurableSessionOverlayMessage | undefined;
  providerAfterMessageId: string | undefined;
  incrementalAnchorFound: boolean;
  normalizedMessageCount: number;
  isExternal: boolean;
  marks: Omit<
    SessionDetailPhaseMarks,
    "sliceEnd" | "augmentEnd" | "responseReady"
  >;
}

async function durableSessionResponse(
  read: SessionDetailRead,
  durable: DurableSessionRead,
): Promise<Response> {
  const { c, deps, query, sessionId, process, overlays, ownership } = read;
  const { loadedSession, overlayCursor } = durable;
  const { afterMessageId, beforeMessageId, trimmedView } = query;
  const projectId = read.projects.workingProjectId;

  const metadata = deps.sessionMetadataService?.getMetadata(sessionId);
  const lastSeenAt =
    deps.notificationService?.getLastSeen(sessionId)?.timestamp;

  const {
    session: windowed,
    paginationInfo,
    overlayAnchor,
  } = selectSessionDetailWindow({
    session: durable.session,
    loadedSession,
    afterMessageId,
    beforeMessageId,
    effectiveTailCompactions: query.effectiveTailCompactions,
    tailFrom: query.tailFrom,
    requestedTailTurns: query.requestedTailTurns,
    overlayCursor,
    providerAfterMessageId: durable.providerAfterMessageId,
    incrementalAnchorFound: durable.incrementalAnchorFound,
  });
  const sliceEnd = performance.now();

  if (!query.publicShare) {
    deps.onIssueWindow?.(
      { sessionId: process?.sessionId ?? windowed.id, projectId },
      windowed.messages,
    );
  }

  const { messages, augmentDiagnostics, trim } =
    await projectDurableSessionMessages(
      windowed.messages,
      read.projectionContext(windowed.provider),
      trimmedView ?? "full",
    );
  // The overlay may advance `updatedAt`; hasUnreadProviderContent needs the
  // pre-overlay timestamp.
  const preRecapUpdatedAt = getEffectiveProviderUpdatedAt(
    windowed.updatedAt,
    process,
  );
  const { session, anchorFound } = overlaySessionRows(
    {
      ...windowed,
      updatedAt: preRecapUpdatedAt,
      messages: mergeSessionDetailRecords(messages, {
        localCommandMessages: overlays.localCommandMessages,
        interruptSources: metadata?.interruptSources,
        hasOlderMessages: Boolean(
          (afterMessageId && !overlayCursor) ||
            paginationInfo?.hasOlderMessages ||
            loadedSession.readWindow?.omittedPrefix,
        ),
        hasNewerMessages: Boolean(beforeMessageId),
      }),
    },
    overlays,
    query,
    overlayAnchor,
  );
  const augmentEnd = performance.now();

  const hasUnread = hasUnreadProviderContent(
    deps.notificationService,
    sessionId,
    preRecapUpdatedAt,
  );
  const contextUsage = displayedContextUsage(
    session.contextUsage,
    process,
    durable.native,
  );

  const marks = {
    ...durable.marks,
    sliceEnd,
    augmentEnd,
    responseReady: performance.now(),
  };
  const timings = sessionDetailTimings(marks, trim);
  c.header(
    "Server-Timing",
    sessionDetailServerTiming(timings, augmentDiagnostics, trim),
  );
  warnAboutCostlySessionDetail({
    query,
    sessionId,
    projectId,
    transcriptProjectId: read.projects.transcriptProjectId,
    process,
    loadedSession,
    session,
    normalizedMessageCount: durable.normalizedMessageCount,
    incrementalAnchorFound: anchorFound ?? durable.incrementalAnchorFound,
    augmentDiagnostics,
    trim,
    timings,
    totalMs: marks.responseReady - marks.requestStart,
  });

  const shareCapture = publicShareCaptureField(query, {
    messages: session.messages,
    process,
    sourceIsExternal: durable.isExternal,
    sourceUpdatedAt: session.updatedAt,
    hasDurableHistory: true,
  });
  const { messages: _messages, ...sessionMetadata } = session;
  return c.json({
    session: {
      ...sessionMetadata,
      projectId,
      nonHumanUserTurn: nonHumanUserTurnField(
        deps.sessionMetadataService,
        sessionId,
      ),
      ownership,
      contextUsage,
      ...storedSessionFields(read, metadata, session),
      // Model comes from the session reader (extracted from JSONL)
      model: session.model,
      effectiveModelSettings: effectiveModelSettingsFromMetadata(metadata),
      effectiveLaunchSettings: metadata?.effectiveLaunchSettings,
      lastSeenAt,
      hasUnread,
      ...read.relationshipFields,
    },
    ...(trimmedView ? { view: trimmedView } : {}),
    messages: session.messages,
    ...(loadedSession.transcriptComplete === false
      ? { transcriptComplete: false }
      : {}),
    transcriptSnapshotUpdatedAt: loadedSession.transcriptSnapshotUpdatedAt,
    ownership,
    ...read.liveState,
    ...shareCapture,
    ...(paginationInfo && { pagination: paginationInfo }),
    ...(read.deferredMessages.length > 0
      ? { deferredMessages: read.deferredMessages }
      : {}),
  });
}

/**
 * `GET /projects/:projectId/sessions/:sessionId`, the session-detail read,
 * with the provider-session loader only it uses. Registered at the route's
 * old position in the sessions route factory so route order is unchanged.
 */
export function registerSessionDetailRoute(
  routes: Hono,
  deps: SessionDetailRouteDeps,
  routing: SessionDetailRouting,
) {
  const {
    resolveSessionProjectRouting,
    buildSessionProjectRedirectPath,
    storedIdentityFor,
  } = routing;
  const loadProviderSession = createProviderSessionLoader(
    deps,
    storedIdentityFor,
  );

  // GET /api/projects/:projectId/sessions/:sessionId - Get session detail
  // Optional query params:
  //   ?afterMessageId=<id> - incremental forward-fetch (append new messages)
  //   ?tailCompactions=<n> - return only last N compact boundaries worth of messages
  //   ?beforeMessageId=<id> - cursor for loading older chunks (used with tailCompactions)
  //   ?tailTurns=<n> - recent-turn selector within the authorized history scope
  //   ?tailFrom=<id> - start selector within the authorized history scope
  //   ?fullHistory=1 - explicitly authorize selectors to inspect full history
  //   ?view=conversation - leave out what Conversation View hides
  const readSessionDetail = async (
    c: SessionDetailContext,
  ): Promise<Response> => {
    const requestStart = performance.now();
    const projectId = c.req.param("projectId");
    const sessionId = c.req.param("sessionId");
    const query = parseSessionDetailQuery(c);
    const { afterMessageId, publicShare } = query;
    const resolveAbsoluteFilePaths = isLimitedRequest(c)
      ? undefined
      : deps.resolveAbsoluteFilePaths;

    // Validate projectId format at API boundary
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    const projects = await resolveSessionProjectRouting(
      projectId as UrlProjectId,
      sessionId,
    );
    if ("redirectProjectId" in projects) {
      return c.redirect(
        buildSessionProjectRedirectPath(
          projects.redirectProjectId,
          sessionId,
          "",
          c.req.url,
        ),
        307,
      );
    }
    if ("error" in projects) {
      return c.json({ error: projects.error }, projects.status);
    }
    const { identityLookup, workingProject } = projects;
    if (identityLookup.kind === "stored" && !identityLookup.identity.native) {
      const saved = savedCreationResponse(c, deps, projects, query.trimmedView);
      if (saved) return saved;
    }
    const projectResolved = performance.now();

    // Check if session is actively owned by a process
    const process = deps.supervisor.getProcessForSession(sessionId);

    // Check if session is being controlled by an external program
    const isExternal = deps.externalTracker?.isExternal(sessionId) ?? false;

    // Check if we've ever owned this session (for orphan detection)
    // Only mark tools as "aborted" if we owned the session and know it terminated
    const wasEverOwned = deps.supervisor.wasEverOwned(sessionId);
    const metadataProvider = savedSessionProvider(
      deps.sessionMetadataService,
      sessionId,
      identityLookup,
    );
    const preferredProvider = metadataProvider ?? process?.provider;
    const overlays = readSessionOverlays(
      deps.sessionMetadataService,
      sessionId,
    );
    const overlayCursor = findDurableOverlayCursor(afterMessageId, [
      ...overlays.recapMessages,
      ...overlays.syntheticDoneMessages,
      ...overlays.localCommandMessages,
    ]);
    const providerAfterMessageId = overlayCursor ? undefined : afterMessageId;

    const loaded = await loadProviderSession(
      projects.transcriptProject,
      sessionId,
      projects.transcriptProjectId,
      preferredProvider,
      providerAfterMessageId,
      {
        ...sessionStateReadOptions(
          sessionId,
          process,
          wasEverOwned,
          deps.sessionMetadataService,
        ),
        ...sessionDetailWindowReadOptions(
          query,
          overlayCursor,
          providerAfterMessageId,
        ),
      },
      identityLookup,
    );
    const { session: loadedSession, nativeSource } = loaded;

    const readEnd = performance.now();
    if (!publicShare)
      observeHarnessTranscript(
        deps.harnessRelationships,
        loaded,
        projects.transcriptProject.path,
      );

    let session = loadedSession
      ? normalizeLoadedSession(
          loadedSession,
          sessionId,
          deps.sessionMetadataService,
          preferredProvider,
        )
      : null;
    if (session && !publicShare)
      confirmCreationFromHistory(
        deps.sessionMetadataService,
        loaded.identity,
        session.messages,
      );
    const normalizedMessageCount = session?.messages.length ?? 0;
    const normalizeEnd = performance.now();
    if (session && loadedSession)
      session = withTaskListSnapshots(session, loadedSession);
    let incrementalAnchorFound = loadedSession?.afterAnchor === "found";
    // A provider's deliberate miss replaces the window even where it holds
    // the cursor.
    if (session && providerAfterMessageId && !loadedSession?.afterAnchor) {
      const sliced = sliceAfterMessageIdWithMatch(
        session.messages,
        providerAfterMessageId,
      );
      session = {
        ...session,
        messages: sliced.messages,
      };
      incrementalAnchorFound = sliced.found;
    }

    // Determine the session ownership
    const ownership = sessionOwnershipFromProcess(process, {
      isExternal,
      fallback: session?.ownership,
    });

    // Get pending input request from active process (for tool approval prompts)
    // This ensures clients get pending requests immediately without waiting for SSE
    const pendingInputRequest =
      process?.state.type === "waiting-input" ? process.state.request : null;
    const providerRuntimeStatus = await readProviderRuntimeStatus(
      deps.supervisor,
      sessionId,
      process,
      publicShare ? undefined : nativeSource?.native,
      session?.provider,
    );

    // Get available slash commands (for "/" button and typed slash menu)
    // The init message that normally carries these gets discarded from the SSE buffer
    // after ~30s, so we attach them to the REST response. Providers with known
    // native built-ins, such as Codex, can expose those while stopped.
    const metadataStart = performance.now();
    const slashCommands = await getSessionSlashCommands(
      process,
      process?.provider ??
        session?.provider ??
        metadataProvider ??
        workingProject.provider,
      deps.sessionMetadataService?.getMetadata(sessionId),
      "recent",
    );
    const deferredMessages = sessionQueueSummaries(deps, sessionId, process);
    const relationshipFields = await readRelationshipFields(
      c,
      deps,
      sessionId,
      process,
      nativeSource,
      publicShare,
    );
    const turnSenders = {
      sessionId,
      service: deps.sessionMetadataService,
      principal: principalFor(c),
      publicShare,
    };
    const metadataMs = performance.now() - metadataStart;

    const read: SessionDetailRead = {
      c,
      deps,
      routing,
      query,
      sessionId,
      projects,
      process,
      overlays,
      ownership,
      liveState: { providerRuntimeStatus, pendingInputRequest, slashCommands },
      deferredMessages,
      relationshipFields,
      projectionContext: (provider) => ({
        provider,
        sessionId,
        projectId: projects.workingProjectId,
        projectPath: workingProject.path,
        publicShare,
        turnSenders,
        toolResultMediaStore: deps.toolResultMediaStore,
        resolveAbsoluteFilePaths,
        augmentDelayMs: deps.persistedAugmentDelayMs,
      }),
    };

    if (!session) {
      // Session file doesn't exist yet - only valid if we own the process
      return process
        ? liveSessionResponse(read, process)
        : missingSessionResponse(read, projectId, loaded.identity);
    }
    if (!loadedSession) {
      throw new Error("Normalized session is missing its reader snapshot");
    }
    return durableSessionResponse(read, {
      session,
      loadedSession,
      native: nativeSource?.native,
      overlayCursor,
      providerAfterMessageId,
      incrementalAnchorFound,
      normalizedMessageCount,
      isExternal,
      marks: {
        requestStart,
        projectResolved,
        readEnd,
        normalizeEnd,
        metadataMs,
      },
    });
  };
  routes.get(
    "/projects/:projectId/sessions/:sessionId",
    sharedConcurrentGet(readSessionDetail),
  );
  registerSessionHydrationRoute(routes, deps, routing, loadProviderSession);
}
