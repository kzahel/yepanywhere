import {
  type ConversationFiles,
  hasConversationFile,
} from "../conversation/conversation-files.js";
import { isYaSessionId, type UrlProjectId } from "@yep-anywhere/shared";
import { SUPERUSER } from "../auth/principal.js";
import type { ApiBackingStore } from "../core-api/backing-store.js";
import type { ApiSession } from "../core-api/contracts.js";
import { CoreApiError } from "../core-api/errors.js";
import { apiSessionState } from "../core-api/owned-sessions.js";
import type { LaunchDefaults } from "../core-api/launch-resolution.js";
import type { CoreApi, CoreApiSources } from "../core-api/service.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import { deferSessionInput } from "../routes/session-input-admission.js";
import type { UserMessage } from "../sdk/types.js";
import type { CreatedSessionParentSource } from "../sessions/created-session-parent-read.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { EventBus } from "../watcher/EventBus.js";
import {
  ProjectBossError,
  ProjectBossService,
  type BossSessionFacts,
} from "./ProjectBossService.js";
import type { ServerSettingsService } from "./ServerSettingsService.js";
import type { SessionWakeDeliveryResult } from "./SessionWakeService.js";

interface ProjectBossRuntimeDeps {
  metadata: SessionMetadataService;
  settings?: ServerSettingsService;
  eventBus?: EventBus;
  /** Both are built after the service, which only calls them on a request. */
  supervisor(): Supervisor;
  core(): Pick<CoreApi, "read">;
  conversationFiles(): Pick<ConversationFiles, "pathOf" | "refreshSoon">;
  relationships: CreatedSessionParentSource & {
    createdSessionCandidates(
      creatorIds: readonly string[],
    ): ReadonlyMap<string, readonly string[]>;
  };
  projectPath(projectId: UrlProjectId): Promise<string | undefined>;
  projectName(projectId: UrlProjectId): string;
}

/** Saved choices that complete a launch through the API. */
export function apiLaunchDefaults(deps: {
  metadata?: SessionMetadataService;
  settings?: ServerSettingsService;
  bosses?: Pick<ProjectBossService, "leads">;
}) {
  return (callerSessionId: string | undefined): LaunchDefaults => ({
    newSession: deps.settings?.getSetting("newSessionDefaults"),
    modelNames: deps.settings?.getSetting("launchModelNames"),
    ...(callerSessionId && {
      callerProvider: deps.metadata?.getProvider(callerSessionId),
      ...(deps.bosses?.leads(callerSessionId) && {
        boss: { workers: deps.settings?.getSetting("projectBoss")?.workers },
      }),
    }),
  });
}

/** What the v0 API asks and tells the bosses. */
export function sessionBossSources(
  bosses: ProjectBossService,
): Required<
  Pick<CoreApiSources, "sessionsUnderBoss" | "setSessionBoss" | "sessionRead">
> {
  const refused = (error: unknown) => {
    if (!(error instanceof ProjectBossError)) return error;
    const code = (
      {
        403: "forbidden",
        404: "session_not_found",
        409: "session_boss_conflict",
      } as const
    )[error.status];
    return new CoreApiError(code, error.message, error.status);
  };
  return {
    sessionsUnderBoss(bossId) {
      try {
        return bosses.sessionsUnder(bossId);
      } catch (error) {
        throw refused(error);
      }
    },
    sessionRead: (callerId, sessionId) => bosses.looked(callerId, sessionId),
    setSessionBoss: (sessionId, bossId, under) =>
      bosses.setByBoss(bossId, sessionId, under).catch((error: unknown) => {
        throw refused(error);
      }),
  };
}

/** Connects the boss relation to this server's sessions. */
export function createProjectBossService(
  deps: ProjectBossRuntimeDeps,
): ProjectBossService {
  const creationState = (sessionId: string) =>
    isYaSessionId(sessionId)
      ? deps.metadata.creations?.statusForSession(sessionId)?.state
      : undefined;

  const describe = async (
    sessionId: string,
  ): Promise<BossSessionFacts | undefined> => {
    try {
      const session = (await deps
        .core()
        .read("session", SUPERUSER, { sessionId })) as ApiSession & {
        backingStore?: ApiBackingStore;
      };
      return {
        projectId: session.projectId as UrlProjectId,
        // Before catalog discovery, v0 supplies process startup as updatedAt.
        updatedAt: session.backingStore?.nativeSessionId
          ? session.updatedAt
          : undefined,
        provider: session.provider ?? undefined,
        title: session.title ?? undefined,
        transcript: session.backingStore?.path ?? undefined,
        conversation: hasConversationFile(
          session.provider ?? undefined,
          session.backingStore?.path,
        )
          ? deps.conversationFiles().pathOf(sessionId)
          : undefined,
      };
    } catch (error) {
      if (
        error instanceof CoreApiError &&
        // Nothing lists a session before its process starts. Until every
        // saved session is read, the API answers that it cannot tell.
        (error.status === 404 ||
          ["saved", "queued", "dispatching"].includes(
            creationState(sessionId) ?? "",
          ))
      )
        return undefined;
      throw error;
    }
  };

  /** Queued while the session's process lives, otherwise by resuming it. */
  const deliver = async (
    sessionId: string,
    message: UserMessage,
    wanted: () => boolean,
  ): Promise<SessionWakeDeliveryResult> => {
    const refused = (error: string): SessionWakeDeliveryResult => ({
      accepted: false,
      status: 503,
      error,
    });
    const live = deps.supervisor().getProcessForSession(sessionId);
    if (live && !live.isTerminated) {
      live.noteInputIntent();
      const queued = await deferSessionInput(live, message, {
        beforeDefer: () =>
          wanted() &&
          (!message.automaticSource ||
            (live.state.type === "idle" &&
              !live.configurationHeld &&
              !live.queuedCompactionBlocksInput)),
      });
      return queued.success
        ? { accepted: true }
        : refused(queued.error ?? "The session refused the message");
    }
    const facts = await describe(sessionId);
    const path = facts && (await deps.projectPath(facts.projectId));
    if (!path) return refused("Session project could not be resolved");
    if (!wanted()) return refused("No longer wanted");
    const resumed = await deps
      .supervisor()
      .resumeSession(sessionId, path, message, undefined, undefined, {
        // Queued, it would take the place of what the user sends meanwhile.
        neverQueue: true,
        // Asked again as the process starts, and refused where one runs by
        // then: whoever started it has a message of their own.
        authorizeResume() {
          if (!wanted()) throw new Error("No longer wanted");
        },
      });
    return "error" in resumed
      ? refused("Session queue is full")
      : { accepted: true };
  };

  const bosses = new ProjectBossService({
    metadata: deps.metadata,
    settings: () => deps.settings?.getSetting("projectBoss"),
    eventBus: deps.eventBus,
    projectName: deps.projectName,
    createdSessions(sessionId) {
      const candidates = deps.relationships.createdSessionCandidates([
        sessionId,
      ]);
      const children = [...(candidates.get(sessionId) ?? [])];
      const parents = deps.relationships.createdSessionParents(children);
      return children.filter((id) => parents.get(id) === sessionId);
    },
    describe,
    creationAccepted: (sessionId) =>
      ![undefined, "deleted"].includes(creationState(sessionId)),
    refreshConversations: (ids) => deps.conversationFiles().refreshSoon(ids),
    promptCacheExpiresAt: (id) => deps.supervisor().promptCacheExpiresAt(id),
    lastContentTime: (id) =>
      deps.supervisor().getProcessForSession(id)?.lastProviderContentTime,
    liveState(sessionId) {
      const process = deps.supervisor().getProcessForSession(sessionId);
      return process && !process.isTerminated
        ? apiSessionState(process)
        : undefined;
    },
    pendingRequest: (sessionId) =>
      deps
        .supervisor()
        .getProcessForSession(sessionId)
        ?.getPendingInputRequest(),
    busy(sessionId) {
      const process = deps.supervisor().getProcessForSession(sessionId);
      return (
        !!process &&
        !process.isTerminated &&
        (process.state.type !== "idle" ||
          process.configurationHeld ||
          process.queuedCompactionBlocksInput ||
          process.getDeferredQueueSummary().length > 0)
      );
    },
    deliver,
    queued: (sessionId, tempId) =>
      !!deps
        .supervisor()
        .getProcessForSession(sessionId)
        ?.getDeferredQueueSummary()
        .some((entry) => entry.tempId === tempId),
    cancel(sessionId, tempId) {
      // Not from the provider's queue, where it may be joined to user input.
      deps
        .supervisor()
        .getProcessForSession(sessionId)
        ?.cancelDeferredMessage(tempId);
    },
  });
  deps.settings?.onSettingsChanged(() => bosses.settingsChanged());
  deps.eventBus?.subscribe((event) => {
    bosses.observe(event);
    if (event.type === "session-created") void bosses.recordCreated();
  });
  bosses.resumeSoon();
  return bosses;
}
