import { randomUUID } from "node:crypto";
import type {
  ProviderName,
  SessionRewindReason,
  SessionRewindRecord,
  UrlProjectId,
} from "@yep-anywhere/shared";
import {
  ClearloopConflictError,
  type ClearloopService,
} from "../services/ClearloopService.js";
import { turnIndexOf } from "../sessions/turn-index.js";
import { readSessionRewindBoundRowId } from "../sessions/claude-rewind-bound.js";
import { findSessionListSummaryAcrossProviders } from "../sessions/provider-resolution.js";
import type { ExternalSessionTracker } from "../supervisor/ExternalSessionTracker.js";
import type { Process } from "../supervisor/Process.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { Project, Session } from "../supervisor/types.js";
import type { EventBus } from "../watcher/index.js";
import {
  isClaudeSdkProviderName,
  providerResolutionDeps,
} from "./session-provider-resolution.js";
import { messageId } from "./session-message-id.js";
import {
  type RewindFailure,
  rewindActivityRefusal,
  rowsDroppedByRewind,
} from "./session-rewind-drop.js";
import {
  precedingChainTurn,
  resolveForkAfterBoundary,
  resolveForkBeforeBoundary,
} from "./session-fork-boundary.js";
import {
  createRestartSourceSessionLoader,
  type RestartSourceSessionDeps,
} from "./session-restart-source.js";
import { listedProjectId } from "../metadata/session-working-project.js";

export interface SessionRewindDeps extends RestartSourceSessionDeps {
  supervisor: Supervisor;
  externalTracker?: ExternalSessionTracker;
  clearloopService?: ClearloopService;
  eventBus?: EventBus;
}

export type RewindCut = {
  kind: "after-user-turn" | "before-user-turn";
  sourceMessageId: string;
};

export function createSessionRewindCommands(
  deps: SessionRewindDeps,
  loadRestartSourceSession = createRestartSourceSessionLoader(deps),
) {
  /**
   * The transcript's last non-progress row with a uuid, read once the process
   * has stopped: every row up to it belongs to a rewind recorded now, and the
   * resumed continuation is written after it.
   */
  const readRewindBoundRowId = async (
    project: Project,
    sessionId: string,
    projectId: UrlProjectId,
    providerName: ProviderName,
  ): Promise<string | undefined> => {
    const resolved = await findSessionListSummaryAcrossProviders(
      project,
      sessionId,
      projectId,
      providerResolutionDeps(deps),
      providerName,
    );
    return resolved
      ? readSessionRewindBoundRowId(
          resolved.source.reader,
          resolved.nativeSessionId,
          projectId,
        )
      : undefined;
  };

  type RewindSuccess = {
    ok: true;
    /** Null when the cut was already the tail and nothing was dropped. */
    record: SessionRewindRecord | null;
    cutMessageId: string;
    processAborted: boolean;
  };

  /** A session as one rewind command read it, shared by its steps. */
  type RewindSource = {
    providerName: ProviderName;
    process: Process | undefined;
    session: Session | null;
  };

  const isRewindProvider = (providerName: ProviderName): boolean =>
    isClaudeSdkProviderName(providerName);

  const resolveRewindProvider = async (
    project: Project,
    projectId: UrlProjectId,
    sessionId: string,
  ): Promise<{ providerName: ProviderName; process: Process | undefined }> => {
    const process = deps.supervisor.getProcessForSession(sessionId);
    const metadataProvider = deps.sessionMetadataService?.getProvider(
      sessionId,
    ) as ProviderName | undefined;
    let providerName = process?.provider ?? metadataProvider;
    if (!providerName) {
      const summary = await findSessionListSummaryAcrossProviders(
        project,
        sessionId,
        projectId,
        providerResolutionDeps(deps),
        undefined,
      );
      providerName = summary?.source.provider ?? project.provider;
    }
    return { providerName, process };
  };

  /**
   * Drop everything after `cutMessageId` from the live conversation: record
   * the rewind, arm it for the next resume, and stop the live process so that
   * resume happens. The transcript file is untouched; the reader groups the
   * dropped rows from the record.
   */
  const rewindSessionToCut = async (input: {
    project: Project;
    projectId: UrlProjectId;
    sessionId: string;
    cutMessageId: string;
    cutTurnIndex: number;
    reason: SessionRewindReason;
    clearloopId?: string;
    clearloopIteration?: number;
    clearloopTotal?: number;
    clearloopPrompt?: string;
    /** The session as the caller just resolved it; absent loads it here. */
    source?: RewindSource;
    beforeMutation?: (stage: "stop" | "record") => void;
  }): Promise<RewindFailure | RewindSuccess> => {
    const { project, projectId, sessionId } = input;
    const { providerName, process } =
      input.source ??
      (await resolveRewindProvider(project, projectId, sessionId));
    if (!isRewindProvider(providerName)) {
      return {
        ok: false,
        error: `${providerName} does not support same-session rewind`,
        status: 409,
      };
    }
    const refusal = rewindActivityRefusal(
      process,
      deps.externalTracker?.isExternal(sessionId) ?? false,
    );
    if (refusal) return refusal;
    const session = input.source
      ? input.source.session
      : await loadRestartSourceSession(
          project,
          sessionId,
          projectId,
          providerName,
          process,
        );
    if (!session) {
      return { ok: false, error: "Session not found", status: 404 };
    }
    const cutIndex = session.messages.findIndex(
      (message) =>
        messageId(message) === input.cutMessageId && !message.rewoundGroupId,
    );
    if (cutIndex < 0) {
      return {
        ok: false,
        error: "The rewind cut is no longer in the session",
        status: 409,
      };
    }
    const dropped = rowsDroppedByRewind(session.messages, cutIndex);
    if (!dropped.hasTail) {
      return {
        ok: true,
        record: null,
        cutMessageId: input.cutMessageId,
        processAborted: false,
      };
    }
    const { droppedTurnCount, droppedFromMessageId } = dropped;
    // The drop guard protects a hand-picked `/clear N` from discarding what
    // the user never saw. A clearloop iteration is discarded whole by
    // contract, task notifications and absorbed queued messages included.
    const droppedPromptIds =
      droppedTurnCount > 1 || input.reason === "clearloop"
        ? []
        : dropped.droppedPromptIds;

    let processAborted = false;
    if (process) {
      input.beforeMutation?.("stop");
      await deps.supervisor.abortSessionWithVerification(sessionId);
      processAborted = true;
    }
    const droppedThroughMessageId = await readRewindBoundRowId(
      project,
      sessionId,
      projectId,
      providerName,
    );
    if (!droppedThroughMessageId) {
      console.warn(
        `Rewind of ${sessionId} found no transcript rows on disk; its group falls back to timestamps`,
      );
    }
    const record: SessionRewindRecord = {
      id: randomUUID(),
      at: new Date().toISOString(),
      cutMessageId: input.cutMessageId,
      cutTurnIndex: input.cutTurnIndex,
      ...(droppedFromMessageId ? { droppedFromMessageId } : {}),
      ...(droppedThroughMessageId ? { droppedThroughMessageId } : {}),
      droppedTurnCount,
      reason: input.reason,
      ...(input.clearloopId ? { clearloopId: input.clearloopId } : {}),
      ...(input.clearloopIteration !== undefined
        ? { clearloopIteration: input.clearloopIteration }
        : {}),
      ...(input.clearloopTotal !== undefined
        ? { clearloopTotal: input.clearloopTotal }
        : {}),
      ...(input.clearloopPrompt
        ? { clearloopPrompt: input.clearloopPrompt }
        : {}),
    };
    input.beforeMutation?.("record");
    await deps.sessionMetadataService?.addRewindRecord(sessionId, record, {
      recordId: record.id,
      cutMessageId: input.cutMessageId,
      ...(droppedPromptIds.length === 1
        ? { dropsTurnPromptId: droppedPromptIds[0] }
        : {}),
    });
    deps.eventBus?.emit({
      type: "session-metadata-changed",
      sessionId,
      projectId: listedProjectId(deps.sessionMetadataService, projectId),
      rewindRecord: record,
      timestamp: new Date().toISOString(),
    });
    return {
      ok: true,
      record,
      cutMessageId: input.cutMessageId,
      processAborted,
    };
  };

  /** Resolve a turn-relative cut to the provider chain entry it keeps. */
  const resolveRewindCut = (
    source: RewindSource & { session: Session },
    sessionId: string,
    cut: RewindCut,
  ):
    | RewindFailure
    | { ok: true; cutMessageId: string; cutTurnIndex: number } => {
    const { providerName, process, session } = source;
    // Numbering spans the full sequence, cleared turns included, but a cut
    // inside a cleared span is a tree hop whose UI is unspecified; refuse it
    // (topics/session-rewind.md § Vocabulary).
    const sourceMessage = session.messages.find(
      (message) => messageId(message) === cut.sourceMessageId,
    );
    if (sourceMessage?.rewoundGroupId) {
      return {
        ok: false,
        error:
          "That turn is inside a cleared span; rewinding into cleared history is not supported yet",
        status: 409,
      };
    }
    const messages = session.messages.filter(
      (message) =>
        (message as { subtype?: unknown }).subtype !== "rewound_group",
    );
    const sourceIsBusy = Boolean(
      deps.externalTracker?.isExternal(sessionId) ||
        process?.state.type === "in-turn" ||
        process?.state.type === "waiting-input",
    );
    const boundary =
      cut.kind === "before-user-turn"
        ? resolveForkBeforeBoundary(messages, cut.sourceMessageId, providerName)
        : resolveForkAfterBoundary(
            messages,
            cut.sourceMessageId,
            sourceIsBusy,
            providerName,
          );
    if ("error" in boundary) {
      return { ok: false, error: boundary.error, status: boundary.status };
    }
    if (boundary.providerBoundary?.kind !== "message") {
      return {
        ok: false,
        error: "Same-session rewind needs a Claude transcript boundary",
        status: 409,
      };
    }
    // The kept turn's stamped ordinal is the record's N: the same number the
    // turn menu shows, so `/clear N` and the label agree by construction.
    // A before cut keeps the previous turn on the source's chain, which a
    // clear may have put well below N−1. The boundary above already refused
    // non-turns; a kept turn that still has no stamp came from an
    // unnormalized history and has no N to record.
    const keptTurn =
      cut.kind === "before-user-turn" && sourceMessage
        ? precedingChainTurn(messages, sourceMessage)
        : sourceMessage;
    const cutTurnIndex = turnIndexOf(keptTurn);
    if (cutTurnIndex === undefined) {
      return {
        ok: false,
        error: "That message is not a user turn",
        status: 409,
      };
    }
    return {
      ok: true,
      cutMessageId: boundary.providerBoundary.messageId,
      cutTurnIndex,
    };
  };

  /**
   * The user turn a typed rewind command names: turn `N`, or the session's
   * last real turn when the command gave no number. Queued commands resolve
   * this at dispatch, so `/clearloop 3: p` queued now loops over whatever the
   * tail is when the project finally goes quiet.
   */
  const typedTurnSourceMessageId = (
    session: Session,
    turnIndex: number | undefined,
  ): RewindFailure | { ok: true; sourceMessageId: string } => {
    const turns = session.messages.filter(
      (message) =>
        !message.rewoundGroupId && turnIndexOf(message) !== undefined,
    );
    const target =
      turnIndex === undefined
        ? turns[turns.length - 1]
        : turns.find((message) => turnIndexOf(message) === turnIndex);
    if (!target) {
      return {
        ok: false,
        error:
          turnIndex === undefined
            ? "The session has no turns to rewind to"
            : `Turn ${turnIndex} is not in the session`,
        status: 409,
      };
    }
    const id = messageId(target);
    if (!id) {
      return { ok: false, error: "That turn has no id", status: 409 };
    }
    return { ok: true, sourceMessageId: id };
  };

  /**
   * The one server operation behind `/clear N` and `/clearloop`, whether the
   * composer sent it or Project Queue dispatched it: refuse what rewind cannot
   * do, read the session once, resolve the kept turn, then rewind or start the
   * loop (topics/session-rewind.md).
   */
  const runRewindCommand = async (input: {
    project: Project;
    projectId: UrlProjectId;
    sessionId: string;
    /** An explicit cut, or typed turn N (the last real turn when absent). */
    target: { cut: RewindCut } | { turnIndex?: number };
    action:
      | { name: "clear"; beforeMutation?: (stage: "stop" | "record") => void }
      | {
          name: "clearloop";
          prompt: string;
          total: number;
          commandText: string;
          patient: boolean;
        };
  }): Promise<
    | RewindFailure
    | { ok: true; rewind: RewindSuccess }
    | {
        ok: true;
        job: Awaited<ReturnType<ClearloopService["start"]>>;
      }
  > => {
    const { project, projectId, sessionId, action } = input;
    const clearloopService = deps.clearloopService;
    if (action.name === "clear" && clearloopService?.isRunning(sessionId)) {
      return {
        ok: false,
        error: "Cancel the running /clearloop before rewinding",
        status: 409,
      };
    }
    const { providerName, process } = await resolveRewindProvider(
      project,
      projectId,
      sessionId,
    );
    if (!isRewindProvider(providerName)) {
      return {
        ok: false,
        error: `${providerName} does not support same-session rewind`,
        status: 409,
      };
    }
    const session = await loadRestartSourceSession(
      project,
      sessionId,
      projectId,
      providerName,
      process,
    );
    if (!session) {
      return { ok: false, error: "Session not found", status: 404 };
    }
    const source = { providerName, process, session };
    let cut: RewindCut;
    if ("cut" in input.target) {
      cut = input.target.cut;
    } else {
      const typed = typedTurnSourceMessageId(session, input.target.turnIndex);
      if (!typed.ok) return typed;
      cut = { kind: "after-user-turn", sourceMessageId: typed.sourceMessageId };
    }
    const resolved = resolveRewindCut(source, sessionId, cut);
    if (!resolved.ok) return resolved;
    if (action.name === "clear") {
      const rewind = await rewindSessionToCut({
        project,
        projectId,
        sessionId,
        cutMessageId: resolved.cutMessageId,
        cutTurnIndex: resolved.cutTurnIndex,
        reason: "clear",
        source,
        beforeMutation: action.beforeMutation,
      });
      return rewind.ok ? { ok: true, rewind } : rewind;
    }
    if (!clearloopService) {
      return { ok: false, error: "clearloop is not available", status: 404 };
    }
    try {
      const job = await clearloopService.start(sessionId, projectId, {
        cutMessageId: resolved.cutMessageId,
        cutTurnIndex: resolved.cutTurnIndex,
        prompt: action.prompt,
        total: action.total,
        commandText: action.commandText,
        ...(action.patient ? { patient: true } : {}),
      });
      return { ok: true, job };
    } catch (error) {
      if (error instanceof ClearloopConflictError) {
        return { ok: false, error: error.message, status: 409 };
      }
      throw error;
    }
  };

  return { resolveRewindProvider, rewindSessionToCut, runRewindCommand };
}
