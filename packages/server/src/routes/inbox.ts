import {
  creationCollectionRows,
  creationSessionSummary,
} from "../sessions/session-creation-view.js";
import {
  fromUrlProjectId,
  type SessionInboxVisibility,
} from "@yep-anywhere/shared";
import { getProjectName } from "../projects/paths.js";
/**
 * Inbox route - aggregates sessions across all projects into prioritized tiers.
 *
 * Tiers (in priority order):
 * 1. needsAttention - Sessions with pendingInputType set (tool-approval or user-question)
 * 2. active - In-turn sessions, idle sessions still retaining provider
 *    background work, or existing sessions targeted by pending Project Queue
 *    work, without pending input
 * 3. recentActivity - Sessions updated in the last 30 minutes (not in tiers 1-2)
 * 4. unread8h - Sessions with hasUnread and updatedAt within 8 hours (not in tiers 1-3)
 * 5. unread24h - Sessions with hasUnread and updatedAt within 24 hours (not in tiers 1-4)
 */

import { getSessionDisplayTitle } from "@yep-anywhere/shared";
import { type Context, Hono } from "hono";
import { nonHumanUserTurnField } from "../metadata/SessionMetadataService.js";
import type {
  ProviderRuntimeStatus,
  RetainedSessionCollectionState,
  SessionProviderPhase,
} from "@yep-anywhere/shared";
import type { RetainedSessionCollections } from "../services/RetainedSessionCollections.js";
import type { GlobalSessionsDeps } from "./global-sessions.js";
import { principalFor } from "../auth/limitedLaunchPolicy.js";
import {
  resolveInboxLineage,
  walkedLineageReads,
} from "../services/inbox-lineage.js";
import { readsCreatedSessionParents } from "../sessions/created-session-parent-read.js";
import { retainedSessionQuery } from "../services/retained-session-query.js";
import { accessibleProjectIdsForRequest } from "./global-sessions.js";
import { measureRetainedQuery } from "../services/session-list-phases.js";
import {
  recordSessionListPhases,
  sessionListTiming,
} from "./session-list-timing.js";
import type { SessionIndexService } from "../indexes/index.js";
import { SourceVersionedSingleFlight } from "../lib/sourceVersionedSingleFlight.js";
import { getLogger } from "../logging/logger.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import type { NotificationService } from "../notifications/index.js";
import type { CodexSessionScanner } from "../projects/codex-scanner.js";
import type { GeminiSessionScanner } from "../projects/gemini-scanner.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { CodexSessionReader } from "../sessions/codex-reader.js";
import type { GeminiSessionReader } from "../sessions/gemini-reader.js";
import { listSessionListSummariesAcrossProviders } from "../sessions/provider-resolution.js";
import { SessionCollectionGeneration } from "../sessions/sessionCollectionGeneration.js";
import type { GrokSessionReader } from "../sessions/grok-reader.js";
import type { PiSessionReader } from "../sessions/pi-reader.js";
import type { ISessionReader, SessionListSummary } from "../sessions/types.js";
import {
  getEffectiveProviderUpdatedAt,
  recapAwareUpdatedAt,
} from "../sessions/recap-overlays.js";
import { sessionProviderPhaseFromProcess } from "../sessions/session-provider-phase.js";
import {
  inboxModelConfig,
  type InboxModelConfig,
} from "../sessions/inbox-model-config.js";
import { sessionRowRuntimeOverlay } from "../sessions/session-runtime-overlay.js";
import type { ProjectQueueService } from "../services/ProjectQueueService.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type {
  AgentActivity,
  PendingInputType,
  Project,
} from "../supervisor/types.js";
import type { EventBus } from "../watcher/index.js";
import type { ProjectDisplayNameResolver } from "../projects/paths.js";
import { buildProviderProjectCatalog } from "./provider-catalog.js";
import {
  getActiveSessionIndexOptions,
  isSessionAutoArchived,
} from "./session-list-options.js";

export interface InboxDeps {
  signal?: AbortSignal;
  retainedCollections?: RetainedSessionCollections;
  scanner: ProjectScanner;
  readerFactory: (project: Project) => ISessionReader;
  supervisor?: Supervisor;
  notificationService?: NotificationService;
  sessionIndexService?: SessionIndexService;
  sessionMetadataService?: SessionMetadataService;
  projectQueueService?: Pick<ProjectQueueService, "listAll">;
  codexScanner?: CodexSessionScanner;
  codexSessionsDir?: string;
  codexReaderFactory?: (projectPath: string) => CodexSessionReader;
  geminiScanner?: GeminiSessionScanner;
  geminiSessionsDir?: string;
  geminiReaderFactory?: (projectPath: string) => GeminiSessionReader;
  grokSessionsDir?: string;
  grokReaderFactory?: (projectPath: string) => GrokSessionReader;
  piSessionsDir?: string;
  piReaderFactory?: (projectPath: string) => PiSessionReader;
  eventBus?: EventBus;
  sessionAutoArchiveDays?: number;
  /** Names a retained row's project; defaults to the path's name. */
  projectDisplayName?: ProjectDisplayNameResolver;
  /**
   * Inbox rows carry no ownership, but the retained walk it shares with the
   * sidebar feeds reads it; the same tracker lets them share one walk.
   */
  externalTracker?: GlobalSessionsDeps["externalTracker"];
  /** Creator relationships; read only for principals allowed to see them. */
  providerChildRelationships?: GlobalSessionsDeps["providerChildRelationships"];
}

type RetryingProviderRuntimeStatus = Extract<
  Exclude<ProviderRuntimeStatus, null>,
  { kind: "retrying" }
>;
type TerminalProviderRuntimeStatus = Extract<
  Exclude<ProviderRuntimeStatus, null>,
  { kind: "terminal" }
>;

/**
 * Inbox row projection of a provider runtime status. It omits per-attempt
 * counters and diagnostics, so a retry that leaves the row's display unchanged
 * does not change the row, and the server caps `message`.
 */
export type InboxProviderRuntimeStatus =
  | Pick<
      RetryingProviderRuntimeStatus,
      | "kind"
      | "provider"
      | "reason"
      | "httpStatus"
      | "startedAt"
      | "retryAt"
      | "source"
      | "message"
    >
  | Pick<
      TerminalProviderRuntimeStatus,
      | "kind"
      | "provider"
      | "reason"
      | "httpStatus"
      | "message"
      | "occurredAt"
      | "source"
      | "scope"
    >;

export interface InboxItem {
  /** Optional known settings; absence requires no capability check or request. */
  modelConfig?: InboxModelConfig;
  creation?: import("@yep-anywhere/shared").SessionCreationStatus;
  creationProvenance?: import("@yep-anywhere/shared").SessionCreationProvenance;
  labels?: string[];
  inboxVisibility?: SessionInboxVisibility;
  nonHumanUserTurn?: import("@yep-anywhere/shared").NonHumanUserTurn | null;
  asyncQuestions?: SessionListSummary["asyncQuestions"];
  sessionId: string;
  /** Same-host creator (`inbox-hierarchy`); absent means none or unknown. */
  createdBySessionId?: string;
  projectId: string;
  projectName: string;
  sessionTitle?: string;
  updatedAt: string;
  customTitle?: string;
  isStarred?: boolean;
  pendingInputType?: PendingInputType;
  activity?: AgentActivity;
  /** What an active session's provider is doing; absent on older servers. */
  providerPhase?: SessionProviderPhase;
  /** Provider retry/stop state (e.g. rate limited); absent when none. */
  providerRuntimeStatus?: InboxProviderRuntimeStatus;
  hasUnread?: boolean;
}

export interface InboxResponse {
  nextTransitionAt?: number;
  catalog?: RetainedSessionCollectionState;
  needsAttention: InboxItem[];
  active: InboxItem[];
  recentActivity: InboxItem[];
  unread8h: InboxItem[];
  unread24h: InboxItem[];
  /**
   * Unarchived ancestors of tier rows that are in no tier, by session id.
   * Limited to `projectId` when the request names one. Absent when empty.
   */
  parents?: Record<string, InboxItem>;
  /**
   * Unarchived created children in no tier, by the id of a tier row or
   * `parents` entry. A listed intermediate parent still counts, since it is in
   * no tier. Same project scope as `parents`. Absent when empty.
   */
  hiddenChildCounts?: Record<string, number>;
}

/** Maximum items per tier to keep response size manageable */
const MAX_ITEMS_PER_TIER = 20;

/**
 * How much enriched inbox state to retain across requests. Rows are compact
 * summaries, not transcripts; this bounds an unusually large install rather
 * than sizing an expected one.
 */
const INBOX_RETENTION_BYTES = 8 * 1024 * 1024;

/** One session, walked and enriched, before any tier decision is made. */
interface EnrichedInboxSession {
  modelConfig?: InboxModelConfig;
  nonHumanUserTurn?: InboxItem["nonHumanUserTurn"];
  creation?: InboxItem["creation"];
  creationProvenance?: InboxItem["creationProvenance"];
  labels?: string[];
  inboxVisibility?: SessionInboxVisibility;
  session: SessionListSummary;
  projectName: string;
  pendingInputType?: PendingInputType;
  activity?: AgentActivity;
  hasUnread?: boolean;
  customTitle?: string;
  isStarred?: boolean;
}

/** Bounds a provider diagnostic repeated in every inbox response and update. */
const RUNTIME_STATUS_MESSAGE_MAX_CHARS = 240;

/** The row shows the retry clock time to the minute; finer changes are noise. */
function retryAtToMinute(retryAt: string | undefined): string | undefined {
  const ms = retryAt ? Date.parse(retryAt) : Number.NaN;
  if (!Number.isFinite(ms)) return retryAt;
  return new Date(ms - (ms % 60_000)).toISOString();
}

/**
 * Keep only what an inbox row shows. Per-attempt counters (`lastSeenAt`,
 * `attempt`, `eventCount`) and sub-minute `retryAt` changes would otherwise
 * republish the row on every retry whose chip text has not changed.
 */
function summarizeProviderRuntimeStatus(
  status: ProviderRuntimeStatus,
): InboxProviderRuntimeStatus | undefined {
  if (!status) return undefined;
  const message =
    status.message && status.message.length > RUNTIME_STATUS_MESSAGE_MAX_CHARS
      ? `${status.message.slice(0, RUNTIME_STATUS_MESSAGE_MAX_CHARS - 1)}…`
      : status.message;
  if (status.kind === "terminal") {
    return {
      kind: "terminal",
      provider: status.provider,
      reason: status.reason,
      ...(status.httpStatus !== undefined
        ? { httpStatus: status.httpStatus }
        : {}),
      message: message ?? "",
      occurredAt: status.occurredAt,
      source: status.source,
      ...(status.scope ? { scope: status.scope } : {}),
    };
  }
  return {
    kind: "retrying",
    provider: status.provider,
    reason: status.reason,
    startedAt: status.startedAt,
    source: status.source,
    ...(status.httpStatus !== undefined
      ? { httpStatus: status.httpStatus }
      : {}),
    ...(status.retryAt ? { retryAt: retryAtToMinute(status.retryAt) } : {}),
    ...(message ? { message } : {}),
  };
}

/** Time thresholds in milliseconds */
const THIRTY_MINUTES_MS = 30 * 60 * 1000;
const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

function getActiveProjectQueueSessionIds(
  projectQueueService: InboxDeps["projectQueueService"],
): Set<string> {
  const sessionIds = new Set<string>();
  if (!projectQueueService) return sessionIds;

  for (const item of projectQueueService.listAll()) {
    if (
      item.target.type === "existing-session" &&
      (item.status === "queued" || item.status === "dispatching")
    ) {
      sessionIds.add(item.target.sessionId);
    }
  }

  return sessionIds;
}

type RetainedInboxRow = Awaited<
  ReturnType<ReturnType<typeof retainedSessionQuery>["inbox"]>
>["sessions"][number];

function enrichedRetainedRow(item: RetainedInboxRow): EnrichedInboxSession {
  return {
    modelConfig: item.modelConfig,
    session: {
      id: item.id,
      projectId: item.projectId as Project["id"],
      title: item.title ?? null,
      fullTitle: item.fullTitle ?? null,
      updatedAt: item.updatedAt,
      provider: item.provider,
      ...(item.asyncQuestions ? { asyncQuestions: item.asyncQuestions } : {}),
    },
    projectName: item.projectName,
    pendingInputType: item.pendingInputType,
    activity: item.activity,
    hasUnread: item.hasUnread,
    customTitle: item.customTitle,
    creationProvenance: item.creationProvenance,
    labels: item.labels,
    inboxVisibility: item.inboxVisibility,
    creation: item.creation,
    nonHumanUserTurn: item.nonHumanUserTurn,
    isStarred: item.isStarred,
  };
}

export function createInboxRoutes(deps: InboxDeps): Hono {
  const routes = new Hono();
  routes.use("*", sessionListTiming("inbox"));

  const collectionGeneration = new SessionCollectionGeneration(
    deps.eventBus,
    () =>
      deps.signal?.aborted
        ? undefined
        : deps.sessionMetadataService?.creations?.generation,
  );
  /**
   * One walk per (project filter, generation, archive cutoff), however many
   * tabs ask for it. The cutoff moves at UTC midnight without any event.
   *
   * The Inbox is mounted by the app shell, so a herd of tabs reconnecting used
   * to run a herd of independent walks over every project — the same defect
   * `GET /api/sessions` had. The generation is the collection's, so the same
   * deny-list over bus events decides when a retained walk stops being usable.
   *
   * `isCurrent` is vacuous for the reason it is on the global session walk: the
   * generation is read before the walk, so a change landing mid-walk leaves the
   * retained entry unreachable rather than wrong.
   */
  const inboxWalks = new SourceVersionedSingleFlight<
    string,
    EnrichedInboxSession[]
  >({
    maxRetainedBytes: INBOX_RETENTION_BYTES,
    estimateBytes: (value) => value.length * 512,
  });

  /**
   * Every unarchived session, or those of one project. A filter names the
   * project a session is filed under, which metadata can make another than the
   * one it was found in. A filtered walk lists only its own project's history
   * unless a session filed there is missing from it; then the shared walk of
   * every project answers.
   */
  async function walkInbox(
    cutoff: number | undefined,
    filterProjectId?: string,
  ): Promise<EnrichedInboxSession[]> {
    const allProjects = await deps.scanner.listProjects();
    const projectsById = new Map(allProjects.map((p) => [p.id, p]));
    const projects = filterProjectId
      ? allProjects.filter((p) => p.id === filterProjectId)
      : allProjects;
    const control = creationCollectionRows(
        deps.sessionMetadataService,
        deps.signal,
      ),
      byId = new Map(control.map((row) => [String(row.sessionId), row]));

    const allSessions: EnrichedInboxSession[] = [];

    const logger = getLogger();
    const providerCatalog = await buildProviderProjectCatalog({
      codexScanner: deps.codexScanner,
      geminiScanner: deps.geminiScanner,
    });
    const projectSessionResults = await Promise.all(
      projects.map(async (project) => {
        try {
          const sessions = await listSessionListSummariesAcrossProviders(
            project,
            {
              readerFactory: deps.readerFactory,
              identities: deps.sessionMetadataService?.identities,
              getRecordedProvider: (id) =>
                deps.sessionMetadataService?.getProvider?.(id),
              sessionIndexService: deps.sessionIndexService,
              codexSessionsDir: deps.codexSessionsDir,
              codexReaderFactory: deps.codexReaderFactory,
              geminiSessionsDir: deps.geminiSessionsDir,
              geminiReaderFactory: deps.geminiReaderFactory,
              geminiHashToCwd: providerCatalog.geminiHashToCwd,
              grokSessionsDir: deps.grokSessionsDir,
              grokReaderFactory: deps.grokReaderFactory,
              piSessionsDir: deps.piSessionsDir,
              piReaderFactory: deps.piReaderFactory,
            },
            providerCatalog,
            // No age limit here: a recap can keep a session whose provider
            // time alone is past the cutoff.
          );
          return { project, sessions };
        } catch (err) {
          logger.warn(
            { err, projectId: project.id },
            "Failed to fetch sessions for inbox project",
          );
          return { project, sessions: [] as SessionListSummary[] };
        }
      }),
    );

    if (filterProjectId) {
      const found = new Set(
        projectSessionResults.flatMap(({ sessions }) =>
          sessions.map((session) => session.id),
        ),
      );
      const filed =
        deps.sessionMetadataService
          ?.collectionState?.()
          .filedUnder(filterProjectId) ?? [];
      // A creation without native history is in `control`, not in a project.
      if (
        filed.some(
          (id) => !found.has(id) && byId.get(id)?.nativeBound !== false,
        )
      )
        return filedUnder(await readWalk(cutoff), filterProjectId);
    }

    // Enrich each session with process state and notification data
    for (const { project, sessions } of projectSessionResults) {
      for (const session of sessions) {
        const metadata = deps.sessionMetadataService?.getMetadata(session.id);
        const process = deps.supervisor?.getProcessForSession(session.id);
        const effectiveUpdatedAt = getEffectiveProviderUpdatedAt(
          session.updatedAt,
          process,
        );
        // The same archive and project rules as `retainedNativeItem`.
        const updatedAt = recapAwareUpdatedAt(
          effectiveUpdatedAt,
          metadata?.recapMessages,
        );
        if (
          metadata?.isArchived ??
          session.isArchived ??
          isSessionAutoArchived({ updatedAt }, cutoff)
        )
          continue;
        const projectId = metadata?.workingProjectId ?? session.projectId;
        // Retained background work reads as "in-turn" here too, so such a
        // session lands in the Active tier rather than Recent Activity.
        const { pendingInputType, activity, hasUnread } =
          sessionRowRuntimeOverlay(process, {
            sessionId: session.id,
            providerUpdatedAt: effectiveUpdatedAt,
            notificationService: deps.notificationService,
          });

        allSessions.push({
          modelConfig: inboxModelConfig(session.provider, process, metadata),
          session: { ...session, projectId, updatedAt },
          projectName: (projectsById.get(projectId) ?? project).name,
          pendingInputType,
          activity,
          hasUnread,
          customTitle: metadata?.customTitle ?? session.customTitle,
          creationProvenance: metadata?.creationProvenance,
          labels: metadata?.labels,
          inboxVisibility: metadata?.inboxVisibility,
          isStarred: metadata?.isStarred ?? session.isStarred ?? false,
        });
      }
    }

    const visible = allSessions.filter((item) => {
      const row = byId.get(item.session.id);
      if (row?.deleted || (row && !row.nativeBound)) return false;
      if (row) item.creation = row.creation;
      return true;
    });
    const seen = new Set(visible.map((item) => item.session.id));
    if (deps.sessionMetadataService)
      for (const row of control) {
        if (seen.has(row.sessionId)) continue;
        const summary = creationSessionSummary(
          row,
          deps.sessionMetadataService,
        );
        if (
          !summary ||
          (summary.isArchived ?? isSessionAutoArchived(summary, cutoff))
        )
          continue;
        visible.push({
          modelConfig: inboxModelConfig(
            summary.provider,
            undefined,
            deps.sessionMetadataService.getMetadata(summary.id),
          ),
          session: summary,
          projectName: (deps.projectDisplayName ?? getProjectName)(
            fromUrlProjectId(summary.projectId),
          ),
          creation: row.creation,
          creationProvenance: summary.creationProvenance,
          labels: summary.labels,
          inboxVisibility: summary.inboxVisibility,
          customTitle: summary.customTitle,
          isStarred: summary.isStarred,
          hasUnread: false,
        });
      }
    return filterProjectId ? filedUnder(visible, filterProjectId) : visible;
  }

  const filedUnder = (sessions: EnrichedInboxSession[], projectId: string) =>
    sessions.filter((item) => item.session.projectId === projectId);

  async function readWalk(
    cutoff: number | undefined,
    filterProjectId?: string,
  ): Promise<EnrichedInboxSession[]> {
    const result = await inboxWalks.run({
      key: filterProjectId ?? "",
      sourceVersion: `${collectionGeneration.current}:${cutoff ?? "none"}`,
      compute: () => walkInbox(cutoff, filterProjectId),
      isCurrent: () => true,
    });
    if (result.status === "stale") {
      // Unreachable while `isCurrent` is vacuous; walking again is the only
      // answer that cannot be wrong if that ever changes.
      return walkInbox(cutoff, filterProjectId);
    }
    return result.value;
  }

  async function readRetained(
    c: Context,
    options: Parameters<ReturnType<typeof retainedSessionQuery>["inbox"]>[0],
  ) {
    recordSessionListPhases(c, { legacyFallback: false });
    const { result, phases } = await measureRetainedQuery(() =>
      retainedSessionQuery(deps.retainedCollections!, deps).inbox(options),
    );
    recordSessionListPhases(c, { legacyFallback: false, ...phases });
    return result;
  }

  // GET /api/inbox - Get prioritized inbox of sessions
  // Optional query param: projectId - filter to a single project
  routes.get("/", async (c) => {
    const requestedAt = Date.now();
    const filterProjectId = c.req.query("projectId");
    const hidden = c.req.query("includeHidden");
    const includeHidden = hidden === "1" || hidden === "true";

    // Only the walk is retained. Tier membership is a wall-clock decision —
    // 30 minutes, 8 hours, 24 hours — so retaining a tiered response would
    // freeze those windows at the instant of the walk, and a session would
    // stay in "Recent Activity" for as long as nothing on the bus moved.
    const activeProjectQueueSessionIds = getActiveProjectQueueSessionIds(
      deps.projectQueueService,
    );
    const relationships = readsCreatedSessionParents(principalFor(c))
      ? deps.providerChildRelationships
      : undefined;
    const retained =
      c.req.query("summaryMode") === "retained" && deps.retainedCollections
        ? await readRetained(c, {
            projectId: filterProjectId,
            accessibleProjectIds: accessibleProjectIdsForRequest(c),
            queueIds: [...activeProjectQueueSessionIds],
            includeHidden,
            now: requestedAt,
            includeCreators: relationships !== undefined,
          })
        : undefined;
    if (!retained) recordSessionListPhases(c, { legacyFallback: true });
    // A shared retained read can select tiers later than this request began;
    // filing its rows by an earlier clock would contradict `nextTransitionAt`.
    const now = retained?.now ?? requestedAt;
    const allSessions: EnrichedInboxSession[] = retained
      ? retained.sessions
          .filter(
            (item) =>
              !item.isArchived &&
              (!filterProjectId || item.projectId === filterProjectId),
          )
          .map(enrichedRetainedRow)
      : await readWalk(
          getActiveSessionIndexOptions(deps.sessionAutoArchiveDays, now)
            ?.activeAfterMs,
          filterProjectId,
        );

    const needsAttention: InboxItem[] = [];
    const active: InboxItem[] = [];
    const recentActivity: InboxItem[] = [];
    const unread8h: InboxItem[] = [];
    const unread24h: InboxItem[] = [];

    const assignedSessionIds = new Set<string>();

    const toInboxItem = (
      item: EnrichedInboxSession,
      nonHumanUserTurn = item.nonHumanUserTurn !== undefined
        ? item.nonHumanUserTurn
        : nonHumanUserTurnField(deps.sessionMetadataService, item.session.id),
    ): InboxItem => {
      // Read live per response, outside the retained walk, like the phase.
      const process = deps.supervisor?.getProcessForSession(item.session.id);
      // The Supervisor getter also covers terminal failures it retains after
      // the Process is reaped.
      const providerRuntimeStatus = summarizeProviderRuntimeStatus(
        deps.supervisor?.getProviderRuntimeStatusForSession(item.session.id) ??
          null,
      );
      return {
        modelConfig:
          inboxModelConfig(item.session.provider, process, undefined) ??
          item.modelConfig,
        nonHumanUserTurn,
        sessionId: item.session.id,
        projectId: item.session.projectId,
        projectName: item.projectName,
        sessionTitle:
          retained && item.session.title == null && !item.customTitle
            ? undefined
            : getSessionDisplayTitle({
                customTitle: item.customTitle,
                title: item.session.title,
              }),
        updatedAt: item.session.updatedAt,
        customTitle: item.customTitle,
        creationProvenance: item.creationProvenance,
        labels: item.labels,
        inboxVisibility: item.inboxVisibility,
        creation: item.creation,
        isStarred: item.isStarred,
        pendingInputType: item.pendingInputType,
        activity: item.activity,
        providerPhase:
          item.activity === "in-turn"
            ? sessionProviderPhaseFromProcess(process)
            : undefined,
        ...(providerRuntimeStatus ? { providerRuntimeStatus } : {}),
        hasUnread: item.hasUnread,
        asyncQuestions: item.session.asyncQuestions,
      };
    };

    // Tier 1: needsAttention - sessions with pending input
    for (const item of allSessions) {
      if (item.pendingInputType) {
        needsAttention.push(toInboxItem(item));
        assignedSessionIds.add(item.session.id);
      }
    }

    // Tier 2: active - live sessions and sessions with pending Project Queue work
    for (const item of allSessions) {
      if (assignedSessionIds.has(item.session.id)) continue;
      if (!includeHidden && item.inboxVisibility === "attention-only") continue;
      if (
        item.activity === "in-turn" ||
        activeProjectQueueSessionIds.has(item.session.id)
      ) {
        active.push(toInboxItem(item));
        assignedSessionIds.add(item.session.id);
      }
    }

    const recentCandidates = includeHidden
      ? allSessions
      : allSessions.filter(
          (item) => (item.inboxVisibility ?? "default") === "default",
        );

    // Tier 3: recentActivity - updated in last 30 minutes
    for (const item of recentCandidates) {
      if (assignedSessionIds.has(item.session.id)) continue;
      const updatedAt = new Date(item.session.updatedAt).getTime();
      if (now - updatedAt <= THIRTY_MINUTES_MS) {
        recentActivity.push(toInboxItem(item));
        assignedSessionIds.add(item.session.id);
      }
    }

    // Tier 4: unread8h - unread and updated within 8 hours
    for (const item of recentCandidates) {
      if (assignedSessionIds.has(item.session.id)) continue;
      if (item.hasUnread) {
        const updatedAt = new Date(item.session.updatedAt).getTime();
        if (now - updatedAt <= EIGHT_HOURS_MS) {
          unread8h.push(toInboxItem(item));
          assignedSessionIds.add(item.session.id);
        }
      }
    }

    // Tier 5: unread24h - unread and updated within 24 hours
    for (const item of recentCandidates) {
      if (assignedSessionIds.has(item.session.id)) continue;
      if (item.hasUnread) {
        const updatedAt = new Date(item.session.updatedAt).getTime();
        if (now - updatedAt <= TWENTY_FOUR_HOURS_MS) {
          unread24h.push(toInboxItem(item));
          assignedSessionIds.add(item.session.id);
        }
      }
    }

    // Ties break by session id, as in `SessionCollectionSql.select`, so the
    // caps keep the same rows on both paths.
    const sortByUpdatedAt = (a: InboxItem, b: InboxItem) =>
      (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) ||
      a.sessionId.localeCompare(b.sessionId);

    needsAttention.sort(sortByUpdatedAt);
    active.sort(sortByUpdatedAt);
    recentActivity.sort(sortByUpdatedAt);
    unread8h.sort(sortByUpdatedAt);
    unread24h.sort(sortByUpdatedAt);

    const tiers = {
      needsAttention: needsAttention.slice(0, MAX_ITEMS_PER_TIER),
      active: active.slice(0, MAX_ITEMS_PER_TIER),
      recentActivity: recentActivity.slice(0, MAX_ITEMS_PER_TIER),
      unread8h: unread8h.slice(0, MAX_ITEMS_PER_TIER),
      unread24h: unread24h.slice(0, MAX_ITEMS_PER_TIER),
    };

    // The retained query resolves lineage itself, against the same synchronized
    // rows. The compatibility walk holds every unarchived session in scope.
    let lineage = retained?.lineage;
    let ancestors = retained?.parents.map(enrichedRetainedRow) ?? [];
    if (!retained && relationships) {
      const byId = new Map(allSessions.map((item) => [item.session.id, item]));
      lineage = resolveInboxLineage(
        Object.values(tiers).flatMap((rows) => rows.map((r) => r.sessionId)),
        walkedLineageReads(relationships, byId),
      );
      ancestors = lineage.ancestorIds.map((id) => byId.get(id)!);
    }
    const parents = ancestors.map((item) => toInboxItem(item));
    if (lineage?.creators.size)
      for (const row of [...Object.values(tiers).flat(), ...parents])
        row.createdBySessionId = lineage.creators.get(row.sessionId);

    const response: InboxResponse = {
      ...(retained?.nextTransitionAt !== undefined
        ? { nextTransitionAt: retained.nextTransitionAt }
        : {}),
      ...(retained ? { catalog: retained.catalog } : {}),
      ...tiers,
      ...(parents.length
        ? {
            parents: Object.fromEntries(
              parents.map((row) => [row.sessionId, row]),
            ),
          }
        : {}),
      ...(lineage && Object.keys(lineage.hiddenChildCounts).length
        ? { hiddenChildCounts: lineage.hiddenChildCounts }
        : {}),
    };

    return c.json(response);
  });

  return routes;
}
