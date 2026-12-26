import type { Hono } from "hono";
import { principalFor } from "../auth/limitedLaunchPolicy.js";
import { isLimitedRequest } from "../auth/principal.js";
import { createdSessionParentField } from "../sessions/created-session-parent-read.js";
import {
  PUBLIC_SHARE_MAX_SUBAGENTS,
  type ProviderName,
  type SessionMetadataResponse,
  type SessionOwnership,
  type UrlProjectId,
  isUrlProjectId,
  nativeViewerFields,
} from "@yep-anywhere/shared";
import {
  nonHumanUserTurnField,
  type SessionMetadata,
} from "../metadata/SessionMetadataService.js";
import { detachSessionMessageProjection } from "../sessions/normalization.js";
import {
  augmentEditToolUses,
  augmentPersistedSessionMessages,
} from "../sessions/persisted-augments.js";
import {
  confirmCreationFromHistory,
  creationAwaitsHistory,
} from "../sessions/creation-history-evidence.js";
import { normalizeSession } from "../sessions/normalization.js";
import {
  mergeProviderChildAgentMappings,
  type ProviderChildLookupMode,
  projectProviderChildren,
  resolveProviderChildSessions,
} from "../sessions/provider-child-sessions.js";
import {
  overlayProviderChildStatuses,
  providerChildPageStatus,
} from "../sessions/provider-child-status.js";
import { listVerifiedSubagents } from "../sessions/verified-subagents.js";
import { findSessionSummaryAcrossProviders } from "../sessions/provider-resolution.js";
import {
  applyRecapOverlayToSummary,
  getEffectiveProviderUpdatedAt,
  hasUnreadProviderContent,
} from "../sessions/recap-overlays.js";
import {
  creationStatusForSession,
  savedCreationView,
} from "../sessions/session-creation-view.js";
import {
  sessionActivityFromProcess,
  sessionOwnershipFromProcess,
} from "../sessions/session-runtime-overlay.js";
import { isAgentId } from "../sessions/agent-id.js";
import {
  claimFileFolderIndex,
  fileFolderLinks,
  sessionFileFolder,
} from "../sessions/session-file-folder.js";
import type { ISessionReader } from "../sessions/types.js";
import type { Process } from "../supervisor/Process.js";
import {
  effectiveModelSettingsFromMetadata,
  getSessionSlashCommands,
} from "./session-detail-routes.js";
import type {
  SessionDetailRouteDeps,
  SessionDetailRouting,
} from "./session-detail-route-deps.js";
import {
  providerResolutionDeps,
  resolveSessionReader,
} from "./session-provider-resolution.js";
import { sessionQueueSummaries } from "./session-queue-summaries.js";
import { sessionWorktreePath } from "../metadata/session-working-project.js";

type ResolvedSessionRouting = Extract<
  Awaited<ReturnType<SessionDetailRouting["resolveSessionProjectRouting"]>>,
  { identityLookup: unknown }
>;

/** The saved creation of a session YA recorded, when it has one to show. */
function storedCreationView(
  deps: SessionDetailRouteDeps,
  routing: ResolvedSessionRouting,
  missingNativeTranscript?: boolean,
) {
  if (routing.identityLookup.kind !== "stored") return undefined;
  return savedCreationView(
    deps.sessionMetadataService,
    routing.identityLookup.identity,
    routing.workingProjectId,
    deps.signal,
    missingNativeTranscript,
  );
}

/**
 * The provider summary the metadata read shows, with recaps overlaid, and the
 * provider's own update time. Settles a pending creation the history confirms.
 */
async function readMetadataSummary(
  deps: SessionDetailRouteDeps,
  {
    sessionId,
    routing,
    process,
    provider,
    storedIdentityFor,
  }: {
    sessionId: string;
    routing: ResolvedSessionRouting;
    process: Process | undefined;
    provider: ProviderName | undefined;
    storedIdentityFor: SessionDetailRouting["storedIdentityFor"];
  },
) {
  const sessionSummaryResult = await findSessionSummaryAcrossProviders(
    routing.transcriptProject,
    sessionId,
    routing.transcriptProjectId,
    providerResolutionDeps(deps),
    provider,
    undefined,
    routing.identityLookup,
  );
  // Only an unsettled startup pays for a history read here.
  if (
    sessionSummaryResult &&
    creationAwaitsHistory(
      deps.sessionMetadataService,
      storedIdentityFor(sessionId),
    )
  ) {
    const loaded = await sessionSummaryResult.source.reader.getSession(
      sessionSummaryResult.nativeSessionId ?? sessionId,
      routing.transcriptProjectId,
    );
    if (loaded)
      confirmCreationFromHistory(
        deps.sessionMetadataService,
        storedIdentityFor(sessionId),
        normalizeSession(loaded).messages,
      );
  }
  const rawSessionSummary = sessionSummaryResult?.summary ?? null;
  const providerUpdatedAt = getEffectiveProviderUpdatedAt(
    rawSessionSummary?.updatedAt ?? "",
    process,
  );
  const recapMessages =
    deps.sessionMetadataService?.getRecapMessages?.(sessionId) ?? [];
  const sessionSummary = rawSessionSummary
    ? applyRecapOverlayToSummary(
        { ...rawSessionSummary, updatedAt: providerUpdatedAt },
        recapMessages,
      )
    : null;
  return { sessionSummaryResult, sessionSummary, providerUpdatedAt };
}

/** The provider YA recorded for the session, before any transcript is read. */
function recordedProvider(
  deps: SessionDetailRouteDeps,
  routing: ResolvedSessionRouting,
  sessionId: string,
  metadata: SessionMetadata | undefined,
): ProviderName | undefined {
  return (
    (routing.identityLookup.kind === "stored"
      ? routing.identityLookup.identity.provider
      : undefined) ??
    (metadata?.provider as ProviderName | undefined) ??
    (deps.sessionMetadataService?.getProvider(sessionId) as
      | ProviderName
      | undefined)
  );
}

async function readMetadataChildren(
  deps: SessionDetailRouteDeps,
  sessionId: string,
  sessionSummaryResult: Awaited<
    ReturnType<typeof findSessionSummaryAcrossProviders>
  >,
  process: Process | undefined,
) {
  return projectProviderChildren(
    await resolveProviderChildSessions(
      sessionSummaryResult?.source.reader,
      sessionSummaryResult?.nativeSessionId ?? sessionId,
      "fresh",
      deps.providerChildRelationships && sessionSummaryResult?.native
        ? {
            service: deps.providerChildRelationships,
            native: sessionSummaryResult.native,
            publicSessionId: sessionId,
          }
        : undefined,
    ),
    sessionId,
    process,
  );
}

function sharedSubagents(
  deps: SessionDetailRouteDeps,
  source: NonNullable<Awaited<ReturnType<typeof resolveSessionReader>>>,
  sessionId: string,
  mode: ProviderChildLookupMode,
) {
  return listVerifiedSubagents(source, {
    service: deps.providerChildRelationships,
    publicSessionId: sessionId,
    mode,
    limit: PUBLIC_SHARE_MAX_SUBAGENTS,
  });
}

/**
 * The agent-mapping, agent-content and metadata reads under
 * `/projects/:projectId/sessions/:sessionId`. Registered at their old
 * position in the sessions route factory so route order is unchanged.
 */
export function registerSessionDetailSubresourceRoutes(
  routes: Hono,
  deps: SessionDetailRouteDeps,
  routing: SessionDetailRouting,
) {
  const {
    resolveSessionProjectRouting,
    buildSessionProjectRedirectPath,
    getGrokNativeProjectId,
    buildGrokNativeRedirectPath,
    rewindRecordIdsFor,
    storedIdentityFor,
  } = routing;

  // GET /api/projects/:projectId/sessions/:sessionId/agents - Get agent mappings
  // Used to find agent sessions for pending Tasks on page reload
  routes.get("/projects/:projectId/sessions/:sessionId/agents", async (c) => {
    const projectId = c.req.param("projectId");

    // Validate projectId format at API boundary
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    const routing = await resolveSessionProjectRouting(
      projectId as UrlProjectId,
      c.req.param("sessionId"),
    );
    if ("redirectProjectId" in routing) {
      return c.redirect(
        buildSessionProjectRedirectPath(
          routing.redirectProjectId,
          c.req.param("sessionId"),
          "/agents",
          c.req.url,
        ),
        307,
      );
    }
    if ("error" in routing) {
      return c.json({ error: routing.error }, routing.status);
    }

    const source = await resolveSessionReader({
      deps,
      project: routing.transcriptProject,
      sessionId: c.req.param("sessionId"),
      projectId: routing.transcriptProjectId,
    });
    if (!source) return c.json({ error: "Session not found" }, 404);
    if (c.req.query("publicShare") === "1") {
      // A share opens these by relation, so it needs every depth and no call
      // that only names one.
      const listed = await sharedSubagents(
        deps,
        source,
        c.req.param("sessionId"),
        c.req.query("fresh") === "1" ? "fresh" : "accepted-or-cheap",
      );
      return c.json({
        ...listed,
        subagents: overlayProviderChildStatuses(
          listed.subagents,
          deps.supervisor.getProcessForSession(c.req.param("sessionId")),
        ),
      });
    }
    const accepted = source.native
      ? deps.providerChildRelationships?.accepted(
          source.native,
          c.req.param("sessionId"),
        )
      : undefined;
    let fresh: Awaited<ReturnType<ISessionReader["getAgentMappings"]>>;
    try {
      fresh = await source.reader.getAgentMappings(source.nativeSessionId);
    } catch (error) {
      if (accepted === undefined) throw error;
      fresh = [];
    }
    const mappings = mergeProviderChildAgentMappings(fresh, accepted);

    return c.json({ mappings });
  });

  // GET /api/projects/:projectId/sessions/:sessionId/agents/:agentId - Get agent session content
  // Used for lazy-loading completed Tasks
  routes.get(
    "/projects/:projectId/sessions/:sessionId/agents/:agentId",
    async (c) => {
      const projectId = c.req.param("projectId");
      const agentId = c.req.param("agentId");

      // Validate projectId format at API boundary
      if (!isUrlProjectId(projectId)) {
        return c.json({ error: "Invalid project ID format" }, 400);
      }
      if (!isAgentId(agentId)) {
        return c.json({ error: "Invalid agent ID format" }, 400);
      }

      const routing = await resolveSessionProjectRouting(
        projectId as UrlProjectId,
        c.req.param("sessionId"),
      );
      if ("redirectProjectId" in routing) {
        return c.redirect(
          buildSessionProjectRedirectPath(
            routing.redirectProjectId,
            c.req.param("sessionId"),
            `/agents/${encodeURIComponent(agentId)}`,
            c.req.url,
          ),
          307,
        );
      }
      if ("error" in routing) {
        return c.json({ error: routing.error }, routing.status);
      }

      const source = await resolveSessionReader({
        deps,
        project: routing.transcriptProject,
        sessionId: c.req.param("sessionId"),
        projectId: routing.transcriptProjectId,
      });
      if (!source) return c.json({ error: "Session not found" }, 404);
      const publicShare = c.req.query("publicShare") === "1";
      const shared = publicShare
        ? (
            await sharedSubagents(
              deps,
              source,
              c.req.param("sessionId"),
              "accepted-or-cheap",
            )
          ).subagents.find(({ id }) => id === agentId)
        : undefined;
      const agentSession =
        publicShare && !shared
          ? null
          : await source.reader.getAgentSession(
              agentId,
              shared?.parentSessionId ?? source.nativeSessionId,
            );

      if (!agentSession) {
        return c.json({ error: "Agent session not found" }, 404);
      }

      const { statusFromTranscript, ...child } = agentSession;
      const status = providerChildPageStatus(
        { id: agentId, statusFromTranscript, ...child },
        {
          process: deps.supervisor.getProcessForSession(
            c.req.param("sessionId"),
          ),
          isExternal:
            deps.externalTracker?.isExternal(c.req.param("sessionId")) ?? false,
        },
      );

      // Add server-rendered HTML to text blocks for markdown display. It holds
      // the links this reader may see, so it goes on a copy, not on the messages
      // a reader may keep and serve to the next one.
      const messages = detachSessionMessageProjection(agentSession.messages);
      if (publicShare) {
        // The share renders its own links, which reach less than the owner's.
        await augmentEditToolUses(messages);
        return c.json({ ...child, messages, status });
      }
      // A subagent shares its parent's folder.
      const savedParent = deps.sessionMetadataService?.getMetadata(
        c.req.param("sessionId"),
      );
      const fileFolder = sessionFileFolder(
        deps.sessionMetadataService,
        savedParent,
        routing,
        principalFor(c),
      );
      const pathIndex = await claimFileFolderIndex(fileFolder);
      try {
        await augmentPersistedSessionMessages(messages, {
          projectFileLinks: fileFolderLinks(
            fileFolder,
            pathIndex,
            isLimitedRequest(c) ? undefined : deps.resolveAbsoluteFilePaths,
          ),
        });
      } finally {
        pathIndex?.release();
      }

      return c.json({
        ...child,
        messages,
        status,
        worktreePath: sessionWorktreePath(
          deps.sessionMetadataService,
          savedParent,
          routing.transcriptProjectId,
        ),
      });
    },
  );

  // GET /api/projects/:projectId/sessions/:sessionId/metadata - Get session metadata only (no messages)
  // Lightweight endpoint for refreshing title, status, etc. without re-fetching all messages
  routes.get("/projects/:projectId/sessions/:sessionId/metadata", async (c) => {
    const projectId = c.req.param("projectId");
    const sessionId = c.req.param("sessionId");

    // Validate projectId format at API boundary
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    const routing = await resolveSessionProjectRouting(
      projectId as UrlProjectId,
      sessionId,
    );
    if ("redirectProjectId" in routing) {
      return c.redirect(
        buildSessionProjectRedirectPath(
          routing.redirectProjectId,
          sessionId,
          "/metadata",
          c.req.url,
        ),
        307,
      );
    }
    if ("error" in routing) {
      return c.json({ error: routing.error }, routing.status);
    }
    if (
      routing.identityLookup.kind === "stored" &&
      !routing.identityLookup.identity.native
    ) {
      const saved = storedCreationView(deps, routing);
      if (saved) return c.json(saved);
    }
    const project = routing.workingProject;

    // Check if session is actively owned by a process
    const process = deps.supervisor.getProcessForSession(sessionId);

    // Check if session is being controlled by an external program
    const isExternal = deps.externalTracker?.isExternal(sessionId) ?? false;

    // Determine the session ownership
    const ownership: SessionOwnership = sessionOwnershipFromProcess(process, {
      isExternal,
    });

    // Get session metadata (custom title, archived, starred)
    const metadata = deps.sessionMetadataService?.getMetadata(sessionId);
    // Get notification data (lastSeenAt, hasUnread)
    const lastSeenEntry = deps.notificationService?.getLastSeen(sessionId);
    const lastSeenAt = lastSeenEntry?.timestamp;

    // Get pending input request from active process
    const pendingInputRequest =
      process?.state.type === "waiting-input" ? process.state.request : null;
    const providerRuntimeStatus =
      deps.supervisor.getProviderRuntimeStatusForSession?.(sessionId) ??
      process?.getProviderRuntimeStatus() ??
      null;

    // Read minimal session info from disk (just for title/timestamps, no messages)
    const metadataProvider = recordedProvider(
      deps,
      routing,
      sessionId,
      metadata,
    );
    const slashCommands = await getSessionSlashCommands(
      process,
      process?.provider ?? metadataProvider ?? project.provider,
      metadata,
    );
    const deferredMessages = sessionQueueSummaries(deps, sessionId, process);
    const { sessionSummaryResult, sessionSummary, providerUpdatedAt } =
      await readMetadataSummary(deps, {
        sessionId,
        routing,
        process,
        provider: metadataProvider ?? process?.provider,
        storedIdentityFor,
      });

    if (!sessionSummary && !process) {
      const saved = storedCreationView(deps, routing, true);
      if (saved) return c.json(saved);

      const canonicalProjectId = await getGrokNativeProjectId(
        sessionId,
        projectId as UrlProjectId,
      );
      if (canonicalProjectId) {
        return c.redirect(
          buildGrokNativeRedirectPath(
            canonicalProjectId,
            sessionId,
            "/metadata",
            c.req.url,
          ),
          307,
        );
      }
      return c.json({ error: "Session not found" }, 404);
    }

    const hasUnread = providerUpdatedAt
      ? hasUnreadProviderContent(
          deps.notificationService,
          sessionId,
          providerUpdatedAt,
        )
      : undefined;

    const providerChildren = await readMetadataChildren(
      deps,
      sessionId,
      sessionSummaryResult,
      process,
    );

    const response = {
      session: {
        id: sessionId,
        projectId: routing.workingProjectId,
        title: sessionSummary?.title ?? null,
        fullTitle: sessionSummary?.fullTitle ?? null,
        createdAt: sessionSummary?.createdAt ?? new Date().toISOString(),
        updatedAt:
          sessionSummary?.updatedAt ||
          providerUpdatedAt ||
          new Date().toISOString(),
        messageCount: sessionSummary?.messageCount ?? 0,
        provider:
          metadataProvider ??
          process?.provider ??
          sessionSummary?.provider ??
          project.provider,
        model: sessionSummary?.model,
        originator: sessionSummary?.originator,
        cliVersion: sessionSummary?.cliVersion,
        source: sessionSummary?.source,
        approvalPolicy: sessionSummary?.approvalPolicy,
        sandboxPolicy: sessionSummary?.sandboxPolicy,
        contextUsage: sessionSummary?.contextUsage,
        effectiveModelSettings: effectiveModelSettingsFromMetadata(metadata),
        effectiveLaunchSettings: metadata?.effectiveLaunchSettings,
        nonHumanUserTurn: nonHumanUserTurnField(
          deps.sessionMetadataService,
          sessionId,
        ),
        customTitle: metadata?.customTitle,
        isArchived: metadata?.isArchived,
        isStarred: metadata?.isStarred,
        clearloop: deps.clearloopService?.getBadge(sessionId),
        rewindRecordIds: rewindRecordIdsFor(sessionId),
        parentSessionId:
          metadata?.parentSessionId ?? sessionSummary?.parentSessionId,
        parentSessionKind:
          metadata?.parentSessionKind ?? sessionSummary?.parentSessionKind,
        forkedFromSessionId:
          metadata?.forkedFromSessionId ?? sessionSummary?.forkedFromSessionId,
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
        initialPrompt:
          metadata?.initialPrompt ?? sessionSummary?.fullTitle ?? undefined,
        ...nativeViewerFields(storedIdentityFor(sessionId)?.native),
        wakeTurnsEnabled: metadata?.wakeTurnsEnabled,
        promptSuggestionMode: metadata?.promptSuggestionMode,
        recapAfterSeconds: metadata?.recapAfterSeconds,
        workingProjectId: metadata?.workingProjectId,
        transcriptProjectId: metadata?.transcriptProjectId,
        worktreePath: sessionWorktreePath(
          deps.sessionMetadataService,
          metadata,
          routing.transcriptProjectId,
        ),
        transcriptDisplayObjects: metadata?.transcriptDisplayObjects,
        lastSeenAt,
        hasUnread,
        ...(providerChildren ? { providerChildren } : {}),
        ...createdSessionParentField(
          deps.providerChildRelationships,
          principalFor(c),
          sessionId,
        ),
      },
      ownership,
      processState:
        sessionActivityFromProcess(process) ?? process?.state.type ?? null,
      providerRuntimeStatus,
      pendingInputRequest,
      slashCommands,
      ...(deferredMessages.length > 0 ? { deferredMessages } : {}),
    } satisfies SessionMetadataResponse;

    return c.json(response);
  });
}
